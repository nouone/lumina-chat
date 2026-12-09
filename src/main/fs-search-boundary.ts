import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

/**
 * Authoritative workspace boundary for Judge file searches, enforced in the main
 * process right before ripgrep runs (renderer-side lexical checks are advisory).
 *
 * The renderer cannot resolve symlinks/junctions, so a Judge search root could
 * textually sit inside the workspace while actually addressing (or descending
 * through) a reparse point that escapes it: OneDrive folders, cloud-only
 * placeholder trees, recycle-bin junctions, unrelated profile directories. This
 * check therefore:
 *
 * 1. resolves the requested directory with `realpathSync.native` (so `..`,
 *    symlinks and junctions are all collapsed to where they really point),
 * 2. requires containment in a realpath'd authorized root, rejecting filesystem
 *    roots as roots,
 * 3. walks the components between root and target with `lstatSync` and refuses
 *    any reparse point (libuv reports junctions as links on Windows).
 *
 * Cloud-only OneDrive placeholders are reparse points too; a workspace granted
 * OUTSIDE them never reaches them, and a root granted INSIDE OneDrive is the
 * user's explicit choice.
 */

export type FsSearchBoundaryResult = { ok: true; canonicalDir: string } | { ok: false; error: string }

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

export function checkFsSearchBoundary(dirPath: string, roots: readonly string[]): FsSearchBoundaryResult {
  if (!roots.length)
    return { ok: false, error: 'No workspace is authorized for Judge review; file search is disabled.' }
  if (typeof dirPath !== 'string' || !dirPath.trim()) return { ok: false, error: 'A filesystem path is required.' }
  if (!path.isAbsolute(dirPath)) return { ok: false, error: `Search path must be absolute: ${dirPath}` }
  if (isFilesystemRoot(path.resolve(dirPath))) return { ok: false, error: 'Refusing to search a filesystem root.' }

  const canonicalDir = canonicalize(dirPath)
  if (!canonicalDir)
    return { ok: false, error: `Search path does not exist or cannot be resolved: ${dirPath}` }

  // Longest matching canonical root wins when roots nest.
  let bestRoot: string | null = null
  for (const root of roots) {
    const canonicalRoot = canonicalize(root)
    if (!canonicalRoot || isFilesystemRoot(canonicalRoot)) continue
    if (isInside(canonicalRoot, canonicalDir) && (!bestRoot || canonicalRoot.length > bestRoot.length)) {
      bestRoot = canonicalRoot
    }
  }
  if (!bestRoot) return { ok: false, error: `Search path is outside the authorized workspace: ${dirPath}` }

  // Component walk: refuse reparse points (symlinks or Windows junctions) between
  // the authorized root and the target. realpath already resolved them above, so
  // this guards any resolution the platform did not fully apply.
  const relative = path.relative(bestRoot, canonicalDir)
  if (relative !== '') {
    let current = bestRoot
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment)
      let stats: ReturnType<typeof lstatSync>
      try {
        stats = lstatSync(current)
      } catch {
        return { ok: false, error: `Search path component is not accessible: ${current}` }
      }
      if (stats.isSymbolicLink())
        return { ok: false, error: `Refusing traversal through a symlink or junction: ${current}` }
    }
  }

  return { ok: true, canonicalDir }
}