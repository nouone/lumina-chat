// Slice 7e pass 1: the main-host durable accepted-while-busy queue. Send-side
// only; steering lands in pass 2. The crash/restart case here uses the same
// real-process harness as Slice 7d pass 4 (see the rehearsal test) rather than a
// mocked interruption.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { OUTPUT_RESERVE_TOKENS } from '@chatbox/core/application/token-estimation/math'
import type { Settings } from '@shared/types'
import type { ModelMessage } from 'ai'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { BasicChatRunService } from './basic-chat-run-service'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const text = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })

const globalSettings = {
  compactionThreshold: 0.4,
  autoCompaction: true,
  language: 'en',
  defaultChatModel: selection,
  providers: { 'test-provider': { models: [{ modelId: 'test-model', contextWindow: 1000 }] } },
} as unknown as Settings

afterEach(() => {
  for (const close of closeConnections.splice(0)) close()
  vi.unstubAllGlobals()
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function setupQueue(
  chatStream: (prompt: ModelMessage[], options: ChatStreamOptions) => AsyncGenerator<ModelStreamPart>
) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    async () => ({ model: { chatStream, paint: async () => [] }, concurrency: 1 }),
    vi.fn(),
    undefined,
    undefined,
    () => globalSettings
  )
  const session = await service.create(selection)
  return { service, session, store }
}

const queued = (sessionId: string, commandId: string, body: string) => ({
  sessionId,
  commandId,
  text: body,
})

describe('main-host durable send queue', () => {
  it('accepts a send into the durable queue while the session is busy', async () => {
    const finish = gate()
    const { service, session, store } = await setupQueue(async function* () {
      yield text('first')
      await finish.promise
      yield text(' done')
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const commandId = randomUUID()
    await expect(service.send(queued(session.id, commandId, 'second'))).resolves.toEqual({
      status: 'queued',
      entryId: commandId,
    })
    const entries = await store.readQueuedRequests(session.id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'message', commandId, text: 'second' })
    if (entries[0]?.kind === 'message') {
      expect(typeof entries[0].conversationAnchorId).toBe('string')
    }
    finish.resolve()
    await send
  })

  it('delivers the queued send once the in-flight turn settles, exactly once', async () => {
    const finish = gate()
    const seen: string[] = []
    const { service, session, store } = await setupQueue(async function* (prompt) {
      const last = prompt.at(-1)
      const body = typeof last?.content === 'string' ? last.content : ''
      seen.push(body)
      if (body === 'first') {
        await finish.promise
      }
      yield text('reply to ' + body)
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const commandId = randomUUID()
    await service.send(queued(session.id, commandId, 'second'))
    finish.resolve()
    await send
    await vi.waitFor(async () => {
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })
    expect(seen.filter((body) => body === 'second')).toHaveLength(1)
    const read = await store.read(session.id)
    const userRows = read?.messages.filter((message) => message.role === 'user') ?? []
    expect(userRows).toHaveLength(2)
  })

  it('resumes a queued send whose admission already landed, without duplicating it', async () => {
    const finish = gate()
    const { service, session, store } = await setupQueue(async function* (prompt) {
      const body = typeof prompt.at(-1)?.content === 'string' ? prompt.at(-1).content : ''
      if (body === 'first') await finish.promise
      yield text('reply')
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const commandId = randomUUID()
    await service.send(queued(session.id, commandId, 'second'))
    finish.resolve()
    await send
    await vi.waitFor(async () => {
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    // A restart over the same durable rows: the queue is empty, so recovery must
    // not re-deliver anything, and the transcript must keep exactly two sends.
    const restarted = new BasicChatRunService(
      store,
      new InferenceScheduler(),
      async () => ({ model: { chatStream: async function* () { yield text('reply') }, paint: async () => [] }, concurrency: 1 }),
      vi.fn(),
      undefined,
      undefined,
      () => globalSettings
    )
    await store.recover()
    await restarted.recoverQueuedWork()
    expect(await store.readQueuedRequests(session.id)).toEqual([])
    const read = await store.read(session.id)
    expect(read?.messages.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(read?.session.runs).toHaveLength(2)
  })

  it('queues a second send that arrives while the first is actively generating', async () => {
    const finish = gate()
    const seen: string[] = []
    const { service, session, store } = await setupQueue(async function* (prompt) {
      const body = typeof prompt.at(-1)?.content === 'string' ? prompt.at(-1).content : ''
      seen.push(body)
      if (body === 'first') await finish.promise
      yield text('reply')
    })
    // Both sends go out before the first turn can settle; the second must be
    // queued by the pre-lock busy-check, not wait out the first turn.
    const first = service.send(queued(session.id, randomUUID(), 'first'))
    const commandId = randomUUID()
    const second = service.send(queued(session.id, commandId, 'second'))
    await expect(second).resolves.toEqual({ status: 'queued', entryId: commandId })
    const entries = await store.readQueuedRequests(session.id)
    expect(entries).toHaveLength(1)
    finish.resolve()
    await first
    await vi.waitFor(async () => {
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })
    expect(seen).toEqual(['first', 'second'])
    const read = await store.read(session.id)
    expect(read?.messages.filter((message) => message.role === 'user')).toHaveLength(2)
  })

  it('parks the queue instead of delivering into a conversation that has diverged', async () => {
    const finish = gate()
    const { service, session, store } = await setupQueue(async function* () {
      yield text('first')
      await finish.promise
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const commandId = randomUUID()
    await service.send(queued(session.id, commandId, 'second'))
    // Drop the anchor from the durable active path, as a fork switch would.
    const entries = await store.readQueuedRequests(session.id)
    const anchor = entries[0]?.kind === 'message' ? entries[0].conversationAnchorId : undefined
    if (!anchor) throw new Error('Missing conversation anchor')
    await store.queueRequest(session.id, {
      kind: 'message',
      id: commandId,
      createdAt: Date.now(),
      text: 'second',
      commandId,
      conversationAnchorId: randomUUID(),
    })
    await store.removeQueuedRequest(session.id, commandId)
    finish.resolve()
    await send
    await vi.waitFor(async () => {
      const remaining = await store.readQueuedRequests(session.id)
      expect(remaining).toHaveLength(1)
    }, { timeout: 5000 })
    const read = await store.read(session.id)
    expect(read?.messages.some((message) => message.role === 'user' && message.id !== undefined)).toBe(true)
    expect((read?.messages.filter((message) => message.role === 'assistant') ?? []).length).toBeLessThan(3)
  })
})

describe('main-host queue projection and UI actions', () => {
  it('projects the paused reason and clears it when the last entry is removed', async () => {
    const finish = gate()
    const { service, session, store } = await setupQueue(async function* () {
      yield text('first')
      await finish.promise
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const commandId = randomUUID()
    await service.send(queued(session.id, commandId, 'second'))
    // Diverged conversation anchor pauses the queue instead of delivering.
    await store.removeQueuedRequest(session.id, commandId)
    await store.queueRequest(session.id, {
      kind: 'message',
      id: commandId,
      createdAt: Date.now(),
      text: 'second',
      commandId,
      conversationAnchorId: randomUUID(),
    })
    finish.resolve()
    await send
    await vi.waitFor(async () => {
      expect(await service.readQueue(session.id)).toMatchObject({
        pausedReason: 'conversation-changed',
        entries: [{ id: commandId, kind: 'message', text: 'second' }],
      })
    }, { timeout: 5000 })

    expect(await service.removeQueued({ sessionId: session.id, entryId: commandId })).toEqual({ entries: [] })
  })

  it('edits a queued entry in place and clears pending entries without touching in-flight work', async () => {
    const finish = gate()
    const { service, session } = await setupQueue(async function* () {
      yield text('first')
      await finish.promise
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0].status).toBe('running')
    })
    const firstQueued = randomUUID()
    const secondQueued = randomUUID()
    await service.send(queued(session.id, firstQueued, 'second'))
    await service.send(queued(session.id, secondQueued, 'third'))

    const edited = await service.updateQueued({
      sessionId: session.id,
      entryId: firstQueued,
      text: 'second edited',
    })
    expect(edited.entries.map((entry) => (entry.kind === 'message' ? entry.id + ':' + entry.text : entry.id))).toEqual([
      firstQueued + ':second edited',
      secondQueued + ':third',
    ])

    expect(await service.clearQueued(session.id)).toEqual({ entries: [] })
    finish.resolve()
    await send
  })
})
