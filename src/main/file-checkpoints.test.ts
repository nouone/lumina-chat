import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { FileCheckpoints } from './file-checkpoints'
import { withFileMutation } from './file-mutations'

it('rewinds repeated edits and creates after reopening, preserving an external change', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'lumina-checkpoints-')))
  try {
    const directory = path.join(root, 'journal')
    const journal = new FileCheckpoints(directory)
    const edited = path.join(root, 'edited.txt')
    const created = path.join(root, 'created.txt')
    const conflict = path.join(root, 'conflict.txt')
    const validate = async (target: string) => path.dirname(target) === root
    const identity = { sessionId: 'session', runId: 'run', toolCallId: 'tool' }
    const write = (target: string, content: string) =>
      withFileMutation(target, () => journal.write(identity, target, content, validate))

    await writeFile(edited, 'before')
    await Promise.all([write(edited, 'first'), write(edited, 'second')])
    await write(created, '')
    await write(conflict, 'Lumina')
    await writeFile(conflict, 'external')

    const reopened = new FileCheckpoints(directory)
    expect(await reopened.rewind('session', 'other-run', validate)).toEqual({ restored: [], conflicts: [], unavailable: [] })
    expect(await reopened.rewind('session', 'run', validate)).toEqual({
      restored: expect.arrayContaining([created, edited]),
      conflicts: [conflict],
      unavailable: [],
    })
    expect(await readFile(edited, 'utf8')).toBe('before')
    await expect(readFile(created)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(conflict, 'utf8')).toBe('external')
    expect(await reopened.rewind('session', 'run', validate)).toEqual({ restored: [], conflicts: [conflict], unavailable: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('recovers a prepared write and refuses a substituted workspace directory', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'lumina-checkpoint-recovery-')))
  try {
    const directory = path.join(root, 'journal')
    const workspace = path.join(root, 'workspace')
    const outside = path.join(root, 'outside')
    await mkdir(workspace)
    await mkdir(outside)
    const target = path.join(workspace, 'file.txt')
    const identity = { sessionId: 'session', runId: 'run', toolCallId: 'tool' }
    const validate = async (file: string) => path.dirname(file) === workspace
    const journal = new FileCheckpoints(directory)
    await writeFile(target, 'before')
    await withFileMutation(target, () => journal.write(identity, target, 'after', validate))
    const [name] = await readdir(directory)
    const entry = path.join(directory, name)
    const checkpoint = JSON.parse(await readFile(entry, 'utf8'))
    await writeFile(entry, JSON.stringify({ ...checkpoint, state: 'prepared' }))
    await rename(workspace, path.join(root, 'original'))
    await writeFile(path.join(outside, 'file.txt'), 'after')
    await symlink(outside, workspace, 'junction')
    const reopened = new FileCheckpoints(directory)
    expect((await reopened.rewind('session', 'run', validate)).conflicts).toEqual([target])
    expect(await readFile(path.join(outside, 'file.txt'), 'utf8')).toBe('after')
    await rm(workspace)
    await rename(path.join(root, 'original'), workspace)
    expect((await reopened.rewind('session', 'run', validate)).restored).toEqual([target])
    expect(await readFile(target, 'utf8')).toBe('before')

    await writeFile(entry, JSON.stringify(checkpoint))
    const expired = path.join(directory, '1000000000000-expired.json')
    await rename(entry, expired)
    expect((await reopened.rewind('session', 'run', validate)).unavailable).toEqual([target])
    expect(JSON.parse(await readFile(expired, 'utf8'))).toMatchObject({ state: 'expired', before: null })
    await reopened.purgeSession('session')
    expect(await readdir(directory)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('lists per-run file changes and rewinds a whole run by run id across sessions', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'lumina-run-changes-')))
  try {
    const directory = path.join(root, 'journal')
    const first = path.join(root, 'first')
    const second = path.join(root, 'second')
    await mkdir(first)
    await mkdir(second)
    const journal = new FileCheckpoints(directory)
    const guardFor = (dir: string) => async (target: string) => path.dirname(target) === dir
    const identity = (sessionId: string, toolCallId: string) => ({ sessionId, runId: 'run-9', toolCallId })

    await writeFile(path.join(first, 'notes.md'), 'before')
    await withFileMutation(path.join(first, 'notes.md'), () => journal.write(identity('sess-a', 't1'), path.join(first, 'notes.md'), 'after', guardFor(first)))
    await journal.write(identity('sess-a', 't2'), path.join(first, 'new.txt'), 'fresh', guardFor(first))
    await journal.write(identity('sess-b', 't1'), path.join(second, 'other.txt'), 'value', guardFor(second))

    expect(await journal.changesForRun('run-9')).toEqual([
      { path: path.join(first, 'notes.md'), kind: 'edited' },
      { path: path.join(first, 'new.txt'), kind: 'created' },
      { path: path.join(second, 'other.txt'), kind: 'created' },
    ])
    expect(await journal.changesForRun('unknown-run')).toEqual([])

    const result = await journal.rewindRun('run-9', (sessionId) => guardFor(sessionId === 'sess-a' ? first : second))
    expect(result.restored.sort()).toEqual([
      path.join(first, 'notes.md'),
      path.join(first, 'new.txt'),
      path.join(second, 'other.txt'),
    ].sort())
    expect(result.conflicts).toEqual([])
    expect(result.unavailable).toEqual([])
    expect(await readFile(path.join(first, 'notes.md'), 'utf8')).toBe('before')
    await expect(readFile(path.join(first, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(second, 'other.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await journal.rewindRun('run-9', (sessionId) => guardFor(sessionId === 'sess-a' ? first : second))).toEqual({ restored: [], conflicts: [], unavailable: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
