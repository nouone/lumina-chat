import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

/**
 * Authoritative workspace boundary for Judge file reads and searches,
 * enforced in the main process right before the filesystem access.
 *
 * 1. realpathSync.native collapses `..`, symlinks and junctions to the real
 *    target;
 * 2. containment in a realpath'd authorized root is required (filesystem
 *    roots never authorize anything);
 * 3. every component between root and target is lstat'd and reparse points
 *    (symlinks/Windows junctions) are refused.
 */

export type FsSearchBoundaryResult = { ok: true; canonicalDir: string } | { ok: false; error: string }

interface BoundaryLabels {
  kind: 'search' | 'read'
  targetName: string
}

function isFilesystemRoot(candidate: string): boolean {
  const root = path.parse(candidate).root
  const stripTrailing = (value: string) => value.replace(/[\\/]+$/, '')
  return stripTrailing(candidate) === stripTrailing(root)
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  if (relative === '') return true
  if (path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && relative !== `../`
}

function canonicalize(value: string): string | null {
  try {
    return realpathSync.native(value)
  } catch {
    return null
  }
}

function checkBoundary(targetPath: string, roots: readonly string[], labels: BoundaryLabels): FsSearchBoundaryResult {
  const noun = labels.kind === 'search' ? 'file search' : 'file read'
  if (!roots.length)
    return { ok: false, error: `No workspace is authorized for Judge review; ${noun} is disabled.` }
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, error: 'A filesystem path is required.' }
  if (!path.isAbsolute(targetPath))
    return { ok: false, error: `${labels.targetName} path must be absolute: ${targetPath}` }
  if (isFilesystemRoot(path.resolve(targetPath)))
    return { ok: false, error: `Refusing to ${labels.kind} a filesystem root.` }

  const canonicalDir = canonicalize(targetPath)
  if (!canonicalDir)
    return { ok: false, error: `${labels.targetName} path does not exist or cannot be resolved: ${targetPath}` }

  let bestRoot: string | null = null
  for (const root of roots) {
    const canonicalRoot = canonicalize(root)
    if (!canonicalRoot || isFilesystemRoot(canonicalRoot)) continue
    if (isInside(canonicalRoot, canonicalDir) && (!bestRoot || canonicalRoot.length > bestRoot.length)) {
      bestRoot = canonicalRoot
    }
  }
  if (!bestRoot)
    return { ok: false, error: `${labels.targetName} path is outside the authorized workspace: ${targetPath}` }

  const relative = path.relative(bestRoot, canonicalDir)
  if (relative !== '') {
    let current = bestRoot
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment)
      let stats: ReturnType<typeof lstatSync>
      try {
        stats = lstatSync(current)
      } catch {
        return { ok: false, error: `${labels.targetName} path component is not accessible: ${current}` }
      }
      if (stats.isSymbolicLink())
        return { ok: false, error: `Refusing traversal through a symlink or junction: ${current}` }
    }
  }

  return { ok: true, canonicalDir }
}

export function checkFsSearchBoundary(dirPath: string, roots: readonly string[]): FsSearchBoundaryResult {
  return checkBoundary(dirPath, roots, { kind: 'search', targetName: 'Search' })
}

/** Realpath + junction-walk boundary for main-side Judge file reads. */
export function checkFsReadBoundary(filePath: string, roots: readonly string[]): FsSearchBoundaryResult {
  return checkBoundary(filePath, roots, { kind: 'read', targetName: 'Read' })
}
