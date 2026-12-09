import { isWindowsFilesystemRoot, isWindowsPathInside, normalizeWindowsAbsolutePath } from './windows-path'

/**
 * Lexical workspace boundary for file-search requests (Judge review tool runtime).
 *
 * A fast, platform-aware pre-check that rejects paths before they ever reach the
 * filesystem: filesystem roots, unresolvable relative paths, and anything outside
 * every authorized root. `..` segments are collapsed before the containment test,
 * so textual traversal cannot spoof a match.
 *
 * This is NOT the authoritative check: symlinks/junctions are invisible to string
 * comparison, so the main process re-validates with realpath + per-component
 * lstat (see src/main/fs-search-boundary.ts) before ripgrep runs.
 */
export type SearchBoundaryResult = { ok: true } | { ok: false; error: string }

function normalizePosixAbsolutePath(filePath: string): string | null {
  if (!filePath.startsWith('/')) return null
  const out: string[] = []
  for (const segment of filePath.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      out.pop()
      continue
    }
    out.push(segment)
  }
  return `/${out.join('/')}`
}

export function checkSearchPathBoundary(params: {
  filePath: string
  roots: readonly string[]
  isWindows: boolean
}): SearchBoundaryResult {
  const { filePath, roots, isWindows } = params
  if (!roots.length)
    return { ok: false, error: 'No workspace is authorized for Judge review; file search is disabled.' }
  if (typeof filePath !== 'string' || !filePath.trim())
    return { ok: false, error: 'A filesystem path is required.' }

  if (isWindows) {
    const normalized = normalizeWindowsAbsolutePath(filePath)
    if (!normalized) return { ok: false, error: `Search path must be an absolute path: ${filePath}` }
    if (isWindowsFilesystemRoot(normalized)) return { ok: false, error: 'Refusing to search a filesystem root.' }
    for (const root of roots) {
      const normalizedRoot = normalizeWindowsAbsolutePath(root)
      if (!normalizedRoot || isWindowsFilesystemRoot(normalizedRoot)) continue
      if (isWindowsPathInside(normalizedRoot, normalized)) return { ok: true }
    }
    return { ok: false, error: `Search path is outside the authorized workspace: ${filePath}` }
  }

  const normalized = normalizePosixAbsolutePath(filePath)
  if (!normalized) return { ok: false, error: `Search path must be an absolute path: ${filePath}` }
  if (normalized === '/') return { ok: false, error: 'Refusing to search a filesystem root.' }
  for (const root of roots) {
    const normalizedRoot = normalizePosixAbsolutePath(root)
    if (!normalizedRoot || normalizedRoot === '/' || normalizedRoot === '') continue
    const rootKey = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    if (normalized.startsWith(rootKey)) return { ok: true }
  }
  return { ok: false, error: `Search path is outside the authorized workspace: ${filePath}` }
}