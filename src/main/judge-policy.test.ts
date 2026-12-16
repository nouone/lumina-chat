// Slice 7h pass 1: main-side Judge read boundary and local-only command tier.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { classifyJudgeRunCommand, classifyLocalRunCommand } from '@shared/tool-policy'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { checkFsReadBoundary } from './fs-search-boundary'

let workspace: string
let outside: string

beforeEach(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'judge-read-boundary-'))
  workspace = path.join(base, 'workspace')
  outside = path.join(base, 'outside')
  mkdirSync(path.join(workspace, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(workspace, 'src', 'file.ts'), 'export const x = 1\n')
  writeFileSync(path.join(outside, 'secret.txt'), 'secret\n')
})

afterEach(() => {
  rmSync(path.dirname(workspace), { recursive: true, force: true })
})

describe('checkFsReadBoundary', () => {
  test('allows files inside the authorized root', () => {
    const result = checkFsReadBoundary(path.join(workspace, 'src', 'file.ts'), [workspace])
    expect(result.ok).toBe(true)
  })

  test('denies paths outside, traversal, roots and empty roots', () => {
    expect(checkFsReadBoundary(path.join(outside, 'secret.txt'), [workspace]).ok).toBe(false)
    expect(checkFsReadBoundary(path.join(workspace, 'src', '..', '..', 'outside', 'secret.txt'), [workspace]).ok).toBe(false)
    const fsRoot = process.platform === 'win32' ? 'C:\\' : '/'
    expect(checkFsReadBoundary(fsRoot, [workspace]).ok).toBe(false)
    expect(checkFsReadBoundary(path.join(workspace, 'src', 'file.ts'), []).ok).toBe(false)
    expect(checkFsReadBoundary(path.join(workspace, 'missing.ts'), [workspace]).ok).toBe(false)
  })

  test('rejects a symlink/junction escape', () => {
    const linkPath = path.join(workspace, 'escape')
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      return
    }
    expect(checkFsReadBoundary(path.join(linkPath, 'secret.txt'), [workspace]).ok).toBe(false)
  })
})

describe('main Judge command tier (local-only)', () => {
  test('allows read-only inspection and local verification', () => {
    expect(classifyJudgeRunCommand('Get-Content file.txt').allowed).toBe(true)
    expect(classifyJudgeRunCommand('git grep -n foo').allowed).toBe(true)
    expect(classifyJudgeRunCommand('npm test').allowed).toBe(true)
    expect(classifyJudgeRunCommand('pnpm run typecheck').allowed).toBe(true)
    expect(classifyJudgeRunCommand('npx tsc --noEmit').allowed).toBe(true)
    expect(classifyJudgeRunCommand('vitest run').allowed).toBe(true)
  })

  test('denies install/ci and local git writes in the Judge tier', () => {
    expect(classifyJudgeRunCommand('npm install').allowed).toBe(false)
    expect(classifyJudgeRunCommand('npm ci').allowed).toBe(false)
    expect(classifyJudgeRunCommand('pnpm install').allowed).toBe(false)
    expect(classifyJudgeRunCommand('git commit -m x').allowed).toBe(false)
    expect(classifyJudgeRunCommand('git add a.ts').allowed).toBe(false)
    expect(classifyJudgeRunCommand('Remove-Item x').allowed).toBe(false)
    // The Executor local tier is unchanged.
    expect(classifyLocalRunCommand('git commit -m x').allowed).toBe(true)
  })
})
