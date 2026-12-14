import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
    expect(await reopened.rewind('session', 'other-run', validate)).toEqual({ restored: [], conflicts: [] })
    expect(await reopened.rewind('session', 'run', validate)).toEqual({
      restored: expect.arrayContaining([created, edited]),
      conflicts: [conflict],
    })
    expect(await readFile(edited, 'utf8')).toBe('before')
    await expect(readFile(created)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(conflict, 'utf8')).toBe('external')
    expect(await reopened.rewind('session', 'run', validate)).toEqual({ restored: [], conflicts: [conflict] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
