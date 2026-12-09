import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { checkFsSearchBoundary } from './fs-search-boundary'

/**
 * The authoritative Judge search boundary. Real filesystem fixtures, because
 * the whole point is resolving `..`, symlinks and Windows junctions the way
 * the platform does (live OneDrive scans proved string checks alone leak).
 */
let workspace: string
let outside: string

beforeEach(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'fs-boundary-'))
  workspace = path.join(base, 'workspace')
  outside = path.join(base, 'outside')
  mkdirSync(path.join(workspace, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(workspace, 'src', 'file.ts'), 'export const x = 1\n')
})

afterEach(() => {
  rmSync(path.dirname(workspace), { recursive: true, force: true })
})

describe('checkFsSearchBoundary', () => {
  test('allows the root itself and anything inside it', () => {
    expect(checkFsSearchBoundary(workspace, [workspace]).ok).toBe(true)
    expect(checkFsSearchBoundary(path.join(workspace, 'src'), [workspace]).ok).toBe(true)
    // '..' that stays inside the workspace resolves back inside.
    const backInside = path.join(workspace, 'src', '..', 'src')
    expect(checkFsSearchBoundary(backInside, [workspace]).ok).toBe(true)
  })

  test('rejects paths outside every authorized root', () => {
    const result = checkFsSearchBoundary(outside, [workspace])
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ error: expect.stringContaining('outside the authorized workspace') })
  })

  test('rejects textual traversal out of the workspace', () => {
    const traversal = path.join(workspace, 'src', '..', '..', 'outside')
    const result = checkFsSearchBoundary(traversal, [workspace])
    expect(result.ok).toBe(false)
  })

  test('rejects filesystem roots as targets and as roots', () => {
    const fsRoot = process.platform === 'win32' ? 'C:\\' : '/'
    const target = checkFsSearchBoundary(fsRoot, [workspace])
    expect(target.ok).toBe(false)
    expect(target).toMatchObject({ error: expect.stringContaining('filesystem root') })

    // A filesystem root as an authorized root never authorizes anything.
    const rooted = checkFsSearchBoundary(path.join(workspace, 'src'), [fsRoot])
    expect(rooted.ok).toBe(false)
  })

  test('denies everything when no workspace is authorized (fail-closed)', () => {
    const result = checkFsSearchBoundary(path.join(workspace, 'src'), [])
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ error: expect.stringContaining('No workspace is authorized') })
  })

  test('rejects nonexistent paths', () => {
    const result = checkFsSearchBoundary(path.join(workspace, 'missing-dir'), [workspace])
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ error: expect.stringContaining('cannot be resolved') })
  })

  test('rejects a symlink/junction inside the workspace that points outside', () => {
    // This is the OneDrive/junction escape: the link path is textually inside
    // the workspace but resolves elsewhere. On Windows junctions work without
    // elevation; elsewhere a plain symlink.
    const linkPath = path.join(workspace, 'escape-link')
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // Link creation unavailable (locked-down host): the containment rule is
      // still covered by the cases above.
      return
    }
    const direct = checkFsSearchBoundary(linkPath, [workspace])
    expect(direct.ok).toBe(false)

    const throughLink = checkFsSearchBoundary(path.join(linkPath, path.basename(outside)), [workspace])
    expect(throughLink.ok).toBe(false)
  })

  test('picks the longest matching root when roots nest', () => {
    const nested = path.join(workspace, 'src')
    const result = checkFsSearchBoundary(path.join(nested, 'file.ts'), [workspace, nested])
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.canonicalDir).toBe(path.resolve(path.join(nested, 'file.ts')))
  })
})