// Slice 7e pass 4: one-time migration of the renderer's localStorage queue into
// the main-host durable queue. These cover the mapping, drop reporting, the
// per-session write barrier, and failure/retry behavior; the real-process crash
// rehearsal lives in basic-chat-queue-rehearsal-electron.test.ts.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { SessionEventBus } from '@chatbox/core/application/session'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { getMessageText } from '@shared/utils/message'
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
  vi.restoreAllMocks()
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function setupMigration(
  chatStream: (prompt: ModelMessage[], options: ChatStreamOptions) => AsyncGenerator<ModelStreamPart> = async function* (
    prompt
  ) {
    const last = prompt.at(-1)
    const body = last && typeof last.content === 'string' ? last.content : ''
    yield text('reply to ' + body)
  }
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

const messageItem = (
  id: string,
  body: string,
  anchor?: string,
  extra: { inFlight?: boolean; steerRequested?: boolean } = {}
) => ({
  kind: 'message' as const,
  id,
  createdAt: 1700000000000,
  ...(anchor ? { conversationAnchorId: anchor } : {}),
  message: { id, role: 'user', contentParts: [{ type: 'text', text: body }] },
  ...extra,
})

async function settled(service: BasicChatRunService, sessionId: string, count: number) {
  await vi.waitFor(
    async () => {
      const read = await service.read(sessionId)
      expect(read?.runs).toHaveLength(count)
      expect(read?.runs.every((run) => run.status === 'completed')).toBe(true)
      expect(await service.readQueue(sessionId)).toEqual({ entries: [] })
    },
    { timeout: 5000 }
  )
}

describe('renderer queue migration into the main host', () => {
  it('migrates messages and compactions in order with ids, anchors and createdAt preserved', async () => {
    const { service, session, store } = await setupMigration()
    const scheduleDrain = vi
      .spyOn(service as unknown as { scheduleDrain: (sessionId: string) => void }, 'scheduleDrain')
      .mockImplementation(() => {})
    const anchor = randomUUID()
    const messageId = randomUUID()
    const compactionId = randomUUID()
    const result = await service.migrateQueue({
      sessionId: session.id,
      items: [
        messageItem(messageId, 'migrated text', anchor, { inFlight: true, steerRequested: true }),
        {
          kind: 'compaction',
          id: compactionId,
          createdAt: 1700000000123,
          prompt: 'Keep exact paths.',
          force: true,
          conversationAnchorId: anchor,
          inFlight: true,
        },
      ],
    })
    expect(result).toEqual({ sessionId: session.id, migrated: [messageId, compactionId], dropped: [] })
    // Stop the scheduled drain before it delivers, to inspect the durable shape.
    const entries = await store.readQueuedRequests(session.id)
    expect(entries).toEqual([
      {
        kind: 'message',
        id: messageId,
        createdAt: 1700000000000,
        text: 'migrated text',
        commandId: messageId,
        conversationAnchorId: anchor,
      },
      {
        kind: 'compaction',
        id: compactionId,
        createdAt: 1700000000123,
        prompt: 'Keep exact paths.',
        force: true,
        conversationAnchorId: anchor,
      },
    ])
    const queuedMessage = entries[0]
    expect(queuedMessage && 'inFlight' in queuedMessage ? queuedMessage.inFlight : undefined).toBeUndefined()
    expect(queuedMessage && 'steerRequested' in queuedMessage ? queuedMessage.steerRequested : undefined).toBeUndefined()
    await store.removeQueuedRequest(session.id, messageId)
    await store.removeQueuedRequest(session.id, compactionId)
    scheduleDrain.mockRestore()
  })

  it('delivers a migrated message once with its preserved id as the admission identity', async () => {
    const seen: string[] = []
    const { service, session, store } = await setupMigration(async function* (prompt) {
      const last = prompt.at(-1)
      const body = last && typeof last.content === 'string' ? last.content : ''
      seen.push(body)
      yield text('reply to ' + body)
    })
    const first = await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'anchor turn' })
    // An admitted send returns the running run; only the queued variant carries entryId.
    expect('entryId' in first).toBe(false)
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
    })
    const read = await service.read(session.id)
    // service.read returns the session runs; the settled reply is the last conversation message.
    const anchor = read?.runs.at(-1)?.reply.id
    if (!anchor) throw new Error('Missing assistant anchor')
    const messageId = randomUUID()
    const result = await service.migrateQueue({ sessionId: session.id, items: [messageItem(messageId, 'migrated text', anchor)] })
    expect(result.dropped).toEqual([])
    await settled(service, session.id, 2)
    expect(seen).toEqual(['anchor turn', 'migrated text'])
    const final = await store.read(session.id)
    const migratedUser = final?.messages.filter((message) => message.role === 'user' && getMessageText(message) === 'migrated text')
    expect(migratedUser).toHaveLength(1)
    expect(final?.session.runs[1]?.commandId).toBe(messageId)
  })

  it('drops only the non-text item, reports why, and migrates the text items around it', async () => {
    const { service, session, store } = await setupMigration()
    const scheduleDrain = vi
      .spyOn(service as unknown as { scheduleDrain: (sessionId: string) => void }, 'scheduleDrain')
      .mockImplementation(() => {})
    const anchor = randomUUID()
    const goodId = randomUUID()
    const imageId = randomUUID()
    const fileId = randomUUID()
    const legacyId = randomUUID()
    const result = await service.migrateQueue({
      sessionId: session.id,
      items: [
        messageItem(goodId, 'plain', anchor),
        {
          kind: 'message',
          id: imageId,
          createdAt: 1,
          conversationAnchorId: anchor,
          message: {
            id: imageId,
            role: 'user',
            contentParts: [
              { type: 'text', text: 'look at this' },
              { type: 'image', storageKey: 'img-1' },
            ],
          },
        },
        {
          kind: 'message',
          id: fileId,
          createdAt: 2,
          message: {
            id: fileId,
            role: 'user',
            contentParts: [{ type: 'text', text: 'read this' }],
            files: [{ id: 'f1', name: 'a.txt' }],
          },
        },
        {
          // kind-less entry persisted before the queue held more than messages
          id: legacyId,
          createdAt: 3,
          message: { id: legacyId, role: 'user', contentParts: [{ type: 'text', text: 'legacy' }] },
        },
      ] as unknown[],
    })
    expect(result).toEqual({
      sessionId: session.id,
      migrated: [goodId, legacyId],
      dropped: [
        { id: imageId, reason: expect.stringContaining('image') },
        { id: fileId, reason: expect.stringContaining('file') },
      ],
    })
    const entries = await store.readQueuedRequests(session.id)
    expect(entries.map((entry) => (entry.kind === 'message' ? entry.text : entry.id))).toEqual(['plain', 'legacy'])
    for (const entry of entries) await store.removeQueuedRequest(session.id, entry.id)
    scheduleDrain.mockRestore()
  })

  it('holds recovery from draining a session until an in-progress migration has fully written', async () => {
    const finishWrite = gate()
    const seen: string[] = []
    const { service, session, store } = await setupMigration(async function* (prompt) {
      const last = prompt.at(-1)
      const body = last && typeof last.content === 'string' ? last.content : ''
      seen.push(body)
      yield text('ok')
    })
    const existingId = randomUUID()
    await store.queueRequest(session.id, {
      kind: 'message',
      id: existingId,
      createdAt: 1,
      text: 'existing',
      commandId: existingId,
    })
    const original = store.queueRequests.bind(store)
    const writeStarted = gate()
    vi.spyOn(store, 'queueRequests').mockImplementation(async (sessionId, entries) => {
      writeStarted.resolve()
      await finishWrite.promise
      await original(sessionId, entries)
    })
    const migratedId = randomUUID()
    // No anchor: this fresh session has no messages, so an anchored item would pause as diverged.
    const migration = service.migrateQueue({ sessionId: session.id, items: [messageItem(migratedId, 'migrated')] })
    await writeStarted.promise
    // Recovery runs while the migration write is still pending; it must wait.
    const recovery = service.recoverQueuedWork()
    await new Promise((resolveWait) => setTimeout(resolveWait, 75))
    expect(seen).toEqual([])
    expect(await store.readQueuedRequests(session.id)).toHaveLength(1)
    finishWrite.resolve()
    await migration
    await recovery
    await settled(service, session.id, 2)
    expect(seen).toEqual(['existing', 'migrated'])
  })

  it('leaves the durable queue unchanged when the migration write fails, so it can be retried', async () => {
    const { service, session, store } = await setupMigration()
    const item = messageItem(randomUUID(), 'retry me', randomUUID())
    const scheduleDrain = vi
      .spyOn(service as unknown as { scheduleDrain: (sessionId: string) => void }, 'scheduleDrain')
      .mockImplementation(() => {})
    const spy = vi.spyOn(store, 'queueRequests').mockRejectedValueOnce(new Error('disk full'))
    await expect(service.migrateQueue({ sessionId: session.id, items: [item] })).rejects.toThrow('disk full')
    expect(await store.readQueuedRequests(session.id)).toEqual([])
    spy.mockRestore()
    // Retry with the same payload succeeds cleanly, once.
    const result = await service.migrateQueue({ sessionId: session.id, items: [item] })
    expect(result.migrated).toEqual([item.id])
    const entries = await store.readQueuedRequests(session.id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: item.id, kind: 'message', text: 'retry me' })
    scheduleDrain.mockRestore()
    await store.removeQueuedRequest(session.id, item.id)
  })

  it('does not duplicate an entry already written by a previous attempt of the same batch', async () => {
    const { service, session, store } = await setupMigration()
    const item = messageItem(randomUUID(), 'once', randomUUID())
    const scheduleDrain = vi
      .spyOn(service as unknown as { scheduleDrain: (sessionId: string) => void }, 'scheduleDrain')
      .mockImplementation(() => {})
    await store.queueRequests(session.id, [
      { kind: 'message', id: item.id, createdAt: item.createdAt, text: 'once', commandId: item.id },
    ])
    const result = await service.migrateQueue({ sessionId: session.id, items: [item] })
    expect(result.migrated).toEqual([item.id])
    expect(await store.readQueuedRequests(session.id)).toHaveLength(1)
    scheduleDrain.mockRestore()
    await store.removeQueuedRequest(session.id, item.id)
  })
})
