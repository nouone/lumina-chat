import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import type { BasicChatCommand, BasicChatRun } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import { createMessage } from '@shared/types'
import { afterEach, expect, it, vi } from 'vitest'
import { BasicChatRunService } from './basic-chat-run-service'
import { promoteDesktopSessionStorage } from './native-session-migration'
import { createNativeSessionStore, LibSqlSessionDatabase, type NativeSessionStore } from './native-session-store'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function database() {
  const directory = await mkdtemp(join(tmpdir(), 'lumina-native-sessions-'))
  cleanup.push(async () => {
    try {
      await rm(directory, { recursive: true, force: true })
    } catch (error) {
      // On Windows libSQL may retain a native file mapping until the test worker exits.
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  })
  const filename = join(directory, 'sessions.sqlite')
  function open() {
    const db = new LibSqlSessionDatabase(filename)
    cleanup.push(() => db.close())
    return createNativeSessionStore(db)
  }
  return { filename, open, store: await open() }
}

function sessionService({ repository }: NativeSessionStore) {
  const service = new SessionService(repository, new SessionWriteCoordinator(repository), new SessionEventBus(), {
    createId: randomUUID,
  })
  cleanup.push(() => service.dispose())
  return service
}

const selection = { provider: 'test', modelId: 'test' }

it('recovers a lost SQLite connection for the next request without replaying or restarting the service', async () => {
  const { store } = await database()
  const storage = new BasicChatSessionRows(store.repository, store.rows)
  const session = { id: randomUUID(), selection, runs: [] }
  await storage.create(session)
  const service = new BasicChatRunService(storage, new InferenceScheduler(), vi.fn(), vi.fn())
  store.db.close()
  await expect(service.read(session.id)).rejects.toThrow()
  expect(await service.read(session.id)).toEqual(session)
  const context = await storage.read(session.id)
  expect(context?.session.id).toBe(session.id)
  const run = {
    id: randomUUID(),
    commandId: randomUUID(),
    status: 'running' as const,
    user: createMessage('user', 'test'),
    reply: { ...createMessage('assistant'), generating: true },
  }
  if (!context) throw new Error('Session was lost after reconnect')
  await storage.admit(session.id, run, context.revision)
  await expect(storage.admit(session.id, run, context.revision)).rejects.toThrow('changed')
  expect((await storage.read(session.id))?.session.runs.map((item) => item.commandId)).toEqual([run.commandId])
})

it('retries partial import and promotes one verified copy of the rows, metadata and references', async () => {
  const { store: source } = await database()
  const { store: destination, open } = await database()
  const sourceService = sessionService(source)
  const user = { ...createMessage('user', 'seed'), files: [{ name: 'seed.txt', fileType: 'text/plain', storageKey: 'file:seed', id: 'seed' }] }
  const first = await sourceService.createSession({ name: 'First', settings: selection, messages: [user] })
  const second = await sourceService.createSession({ name: 'Second', settings: selection, messages: [] })
  const read = vi.fn(async (id: string) => ({
    snapshot: await source.rows.readSnapshot(id),
    record: await source.records.getRecord(id),
    metadata: await source.meta.getById(id),
  }))
  const reserve = async () => ({ inventory: async () => [first.id, second.id], read })
  read
    .mockImplementationOnce(async () => ({
      snapshot: await source.rows.readSnapshot(first.id),
      record: null,
      metadata: await source.meta.getById(first.id),
    }))
    .mockRejectedValueOnce(new Error('legacy reader exited'))
  await expect(promoteDesktopSessionStorage(destination, reserve)).rejects.toThrow('legacy reader exited')
  expect(await destination.db.query('SELECT id FROM desktop_session_authority')).toEqual([])
  await promoteDesktopSessionStorage(destination, reserve)
  const restarted = await open()
  const reopenLegacy = vi.fn(reserve)
  await promoteDesktopSessionStorage(restarted, reopenLegacy)
  expect(reopenLegacy).not.toHaveBeenCalled()
  const readService = sessionService(restarted)
  const transcript = await readService.readSessionTranscriptWindow({ sessionId: first.id, limit: 20 })
  expect(transcript?.messages.map((row) => row.message)).toEqual([user])
  expect(await restarted.rows.getRevision(first.id)).toBe(await source.rows.getRevision(first.id))
  expect(await restarted.meta.getById(first.id)).toEqual(await source.meta.getById(first.id))
})

it('settles an interrupted SQLite checkpoint and deduplicates after reopening the database', async () => {
  const { store, open } = await database()
  const storage = new BasicChatSessionRows(store.repository, store.rows)
  const session = { id: randomUUID(), selection, runs: [] }
  await storage.create(session)
  const run = {
    id: randomUUID(),
    commandId: randomUUID(),
    status: 'running' as const,
    user: createMessage('user', 'hello'),
    reply: { ...createMessage('assistant', 'partial'), generating: true },
  }
  const initial = await storage.read(session.id)
  if (!initial) throw new Error('Expected a committed session')
  await storage.admit(session.id, run, initial.revision)
  store.db.close()
  const reopened = await open()
  const recovered = new BasicChatSessionRows(reopened.repository, reopened.rows)
  await recovered.recover()
  const provider = vi.fn()
  const service = new BasicChatRunService(recovered, new InferenceScheduler(), provider, vi.fn())
  await expect(service.send({ sessionId: session.id, commandId: run.commandId, text: 'hello' })).rejects.toThrow(
    'already admitted'
  )
  expect(provider).not.toHaveBeenCalled()
  const read = await sessionService(reopened).readSessionTranscriptWindow({ sessionId: session.id, limit: 20 })
  expect(read?.messages.map((row) => row.messageId)).toEqual([run.user.id, run.reply.id])
  expect(read?.messages[1].message).toMatchObject({ generating: false, contentParts: run.reply.contentParts })
})

it.each(['admission', 'checkpoint'])(
  'recovers after forcefully ending the run host at %s',
  async (phase) => {
    const directory = await mkdtemp(join(tmpdir(), 'lumina-session-crash-'))
    cleanup.push(async () => {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch (error) {
        if (process.platform !== 'win32' || !['EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
    })
    const filename = join(directory, 'sessions.sqlite')
    const child = fork(
      fileURLToPath(new URL('./native-session-crash.fixture.ts', import.meta.url)),
      [filename, phase],
      {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      }
    )
    const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    let fixture: { command: BasicChatCommand; admitted: BasicChatRun }
    try {
      fixture = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Run host did not reach the crash boundary')), 10_000)
        child.once('message', (value) => {
          clearTimeout(timeout)
          resolve(value as { command: BasicChatCommand; admitted: BasicChatRun })
        })
        child.once('error', (error) => {
          clearTimeout(timeout)
          reject(error)
        })
        child.once('exit', (code) => {
          clearTimeout(timeout)
          reject(new Error(`Run host exited before the crash boundary (${code})`))
        })
      })
    } finally {
      child.kill('SIGKILL')
      await exit
    }
    const db = new LibSqlSessionDatabase(filename)
    cleanup.push(() => db.close())
    const store = await createNativeSessionStore(db)
    const storage = new BasicChatSessionRows(store.repository, store.rows)
    await storage.recover()
    const provider = vi.fn()
    const service = new BasicChatRunService(storage, new InferenceScheduler(), provider, vi.fn())
    const recovered = (await service.read(fixture.command.sessionId))?.runs[0]
    expect(recovered).toMatchObject({ id: fixture.admitted.id, status: 'interrupted', reply: { generating: false } })
    expect(recovered?.reply.contentParts).toEqual(
      phase === 'checkpoint' ? [{ type: 'text', text: 'durable partial reply', stepIndex: 0 }] : []
    )
    await expect(service.send(fixture.command)).rejects.toThrow('already admitted')
    expect(provider).not.toHaveBeenCalled()
    const transcript = await sessionService(store).readSessionTranscriptWindow({
      sessionId: fixture.command.sessionId,
      limit: 20,
    })
    expect(transcript?.messages.map(({ messageId }) => messageId)).toEqual([
      fixture.admitted.user.id,
      fixture.admitted.reply.id,
    ])
  },
  15_000
)
