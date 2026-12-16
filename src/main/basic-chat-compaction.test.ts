import { hasPendingSessionGeneration, withSessionGenerationLock } from '@chatbox/core/generation'
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import {
  BASIC_CHAT_RUNS,
  type BasicChatAuxiliaryPurpose,
  type BasicChatInferenceReservation,
} from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { subscriptionProviderId } from '@shared/oauth/chatgpt-subscription-shared'
import { OUTPUT_RESERVE_TOKENS } from '@chatbox/core/application/token-estimation/math'
import type { Settings } from '@shared/types'
import type { ModelMessage } from 'ai'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBasicChatRunClient } from '@/packages/basic-chat-run-client'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { BasicChatRunService } from './basic-chat-run-service'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const text = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })
const command = (sessionId: string, text = 'Hello') => ({ sessionId, commandId: randomUUID(), text })

/** Small context window so a few messages cross the compaction threshold. */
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

// Send prompts are a single user message; summary prompts are the planned
// conversation plus the appended summarize instruction.
const isSummaryPrompt = (prompt: ModelMessage[]) =>
  prompt.length >= 2 && prompt.at(-1)?.role === 'user'

/** Waits until the admitted reply finishes, so the next command sees a settled session. */
const settled = (service: BasicChatRunService, sessionId: string) =>
  vi.waitFor(async () => {
    const read = await service.read(sessionId)
    expect(read?.runs[0].status).toBe('completed')
  })

async function setupCompaction(
  chatStream: (prompt: ModelMessage[], options: ChatStreamOptions) => AsyncGenerator<ModelStreamPart>,
  options: {
    readGlobalSettings?: () => Settings
    resolveSummarySelection?: (
      sessionSettings: import('@shared/types').SessionSettings
    ) => import('@shared/basic-chat-runs').BasicChatSelection
    reservation?: import('@shared/basic-chat-runs').BasicChatInferenceReservation
    concurrency?: number
  } = {}
) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  const scheduler = new InferenceScheduler()
  const concurrency = options.concurrency ?? 1
  const resolve = vi.fn(async () => ({ model: { chatStream, paint: async () => ['data:image/png;base64,AAAA'] }, concurrency }))
  const report = vi.fn()
  const mirrorCompaction = vi.fn()
  const service = new BasicChatRunService(
    store,
    scheduler,
    resolve,
    report,
    undefined,
    undefined,
    options.readGlobalSettings ?? (() => globalSettings),
    options.resolveSummarySelection,
    options.reservation,
    undefined,
    mirrorCompaction
  )
  const session = await service.create(selection)
  return { service, session, store, resolve, report, mirrorCompaction }
}

describe('main-host compaction', () => {
  it('replays bounded progress to a fresh client, then resolves the full durable summary', async () => {
    const finish = gate()
    const full = 'x'.repeat(5000) + 'end'.repeat(100)
    const { service, session, store, mirrorCompaction } = await setupCompaction(async function* (prompt) {
      if (!isSummaryPrompt(prompt)) {
        yield text('ok')
        return
      }
      yield text('x'.repeat(5000))
      for (let i = 0; i < 100; i++) yield text('end')
      await finish.promise
    })
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    const writes = vi.spyOn(store, 'checkpointCompaction')
    const pending = service.compact({ sessionId: session.id, kind: 'manual' })
    const connect = () => createBasicChatRunClient(async (channel, payload) => {
      expect(channel).toBe(BASIC_CHAT_RUNS.read)
      return structuredClone(await service.read(payload))
    })
    try {
      await vi.waitFor(async () => {
        const run = (await connect().read(session.id))?.compaction
        expect(run?.status).toBe('running')
        expect(run?.streamingText).toBe(full.slice(-4096))
      }, { timeout: 3000 })
      expect(writes.mock.calls.length).toBeLessThan(10)
    } finally {
      finish.resolve()
    }
    await pending
    const run = (await connect().read(session.id))?.compaction
    expect(run).toMatchObject({ status: 'completed', streamingText: '', summaryMessageId: expect.any(String) })
    expect(mirrorCompaction).toHaveBeenLastCalledWith({ sessionId: session.id, compaction: run })
    const summary = (await store.read(session.id))?.messages.find((message) => message.id === run?.summaryMessageId)
    expect(summary?.contentParts).toEqual([{ type: 'text', text: full }])
  })

  it('replays the failed prompt and resolves interrupted checkpoints on recovery', async () => {
    const { service, session, store } = await setupCompaction(async function* (prompt) {
      if (isSummaryPrompt(prompt)) throw new Error('Provider unavailable')
      yield text('ok')
    })
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    await service.compact({ sessionId: session.id, kind: 'manual', prompt: 'Keep paths' })
    const run = (await store.read(session.id))?.session.compaction
    expect(run).toMatchObject({ status: 'failed', error: 'Auxiliary generation failed', retryPrompt: 'Keep paths' })
    if (!run) throw new Error('Missing checkpoint')
    await store.checkpointCompaction(session.id, { ...run, status: 'running', error: null })
    await store.recover()
    expect((await service.read(session.id))?.compaction).toMatchObject({
      status: 'failed', error: 'Compaction interrupted', retryPrompt: 'Keep paths',
    })
  })

  it('runs the automatic threshold check inside send admission and blocks the send when the summary fails', async () => {
    const reservation = {
      reserveInference: vi.fn(async () => ({ allowed: false, reason: 'tokens' })),
      reconcileInference: vi.fn(async () => {}),
    }
    const { service, session } = await setupCompaction(
      async function* () {
        yield text('ok')
      },
      { reservation }
    )
    // First send: nothing to compact yet, so the check skips without a model call.
    await expect(service.send(command(session.id, 'x'.repeat(5000)))).resolves.toMatchObject({ status: 'running' })
    await settled(service, session.id)
    // Second send: the stored conversation now crosses the threshold, the summary
    // is denied by the budget, and the failed compression blocks the send.
    await expect(service.send(command(session.id))).rejects.toThrow('Summary budget exceeded (tokens)')
    expect(reservation.reserveInference).toHaveBeenCalledTimes(1)
    expect(reservation.reconcileInference).not.toHaveBeenCalled()
  })

  it('compacts manually with the given prompt and without one, committing the summary durably', async () => {
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupCompaction(
      async function* (prompt) {
        prompts.push(prompt)
        if (isSummaryPrompt(prompt)) yield text('Handoff summary')
        else yield text('ok')
      }
    )
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    const result = await service.compact({ sessionId: session.id, kind: 'manual', prompt: 'Keep all decisions.' })
    expect(result).toMatchObject({ status: 'compacted' })
    const summaryCall = prompts.find((prompt) => isSummaryPrompt(prompt))
    expect(summaryCall?.at(-1)).toMatchObject({ role: 'user' })
    expect(JSON.stringify(summaryCall?.at(-1)?.content)).toContain('Keep all decisions.')
    const read = await store.read(session.id)
    const summary = read?.messages.find((message) => message.isSummary)
    expect(summary?.contentParts).toEqual([{ type: 'text', text: 'Handoff summary' }])
    if (result.status === 'compacted') {
      const coverage = result.coverage
      expect(coverage.kind).toBe('conversation')
      expect(summary?.id).not.toBe(coverage.boundaryMessageId)
    }
    // The default prompt applies when no custom prompt is given.
    prompts.length = 0
    const plain = await service.compact({ sessionId: session.id, kind: 'manual' })
    expect(plain).toMatchObject({ status: 'compacted' })
    const plainCall = prompts.find((prompt) => isSummaryPrompt(prompt))
    expect(JSON.stringify(plainCall?.at(-1)?.content)).toContain('handoff briefing')
  })

  it('queues a manual compression durably while the session is busy and drains it after the reply settles', async () => {
    const finish = gate()
    const { service, session, store } = await setupCompaction(
      async function* (prompt) {
        if (isSummaryPrompt(prompt)) yield text('Queued summary')
        else {
          yield text('partial')
          await finish.promise
        }
      }
    )
    const send = service.send(command(session.id, 'x'.repeat(5000)))
    await vi.waitFor(async () => {
      const read = await service.read(session.id)
      expect(read?.runs[0].status).toBe('running')
    })
    const queued = await service.compact({ sessionId: session.id, kind: 'manual', prompt: 'While busy.' })
    expect(queued).toMatchObject({ status: 'queued' })
    if (queued.status === 'queued') {
      const entries = await store.readQueuedCompactions(session.id)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ kind: 'compaction', id: queued.entryId, prompt: 'While busy.' })
    }
    finish.resolve()
    await send
    await vi.waitFor(
      async () => {
        expect(await store.readQueuedCompactions(session.id)).toEqual([])
      },
      { timeout: 5000 }
    )
    const read = await store.read(session.id)
    expect(read?.messages.some((message) => message.isSummary && message.contentParts?.[0]?.type === 'text')).toBe(true)
  })

  it('runs generation-time compaction alongside the in-flight turn and validates the command', async () => {
    const finish = gate()
    const { service, session } = await setupCompaction(
      async function* (prompt) {
        if (isSummaryPrompt(prompt)) yield text('Generation summary')
        else {
          // The tool-call part lands in the durable reply through the first
          // checkpoint, so generation-time compaction can target it mid-turn.
          yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'search', input: {} } as ModelStreamPart
          await finish.promise
          yield text('working')
        }
      },
      // Two permits so the mid-turn summary does not wait behind the stalled reply.
      { concurrency: 2 }
    )
    await expect(
      service.compact({ sessionId: session.id, kind: 'generation', retainedToolCallId: 'call_1' })
    ).rejects.toThrow('target message')
    const send = service.send(command(session.id, 'x'.repeat(5000)))
    await vi.waitFor(async () => {
      const read = await service.read(session.id)
      const reply = read?.runs[0].reply
      expect(reply?.contentParts?.some((part) => part.type === 'tool-call')).toBe(true)
    })
    const run = (await service.read(session.id))?.runs[0]
    const result = await service.compact({
      sessionId: session.id,
      kind: 'generation',
      targetMessageId: run!.reply.id,
      retainedToolCallId: 'call_1',
    })
    expect(result).toMatchObject({ status: 'compacted' })
    if (result.status === 'compacted') {
      expect(result.coverage).toMatchObject({ kind: 'generation', targetMessageId: run!.reply.id, retainedToolCallId: 'call_1' })
    }
    finish.resolve()
    await send
  })

  it('reserves exactly one ledger-shaped charge per summary and reconciles it afterwards', async () => {
    const reservation = {
      reserveInference: vi.fn<BasicChatInferenceReservation['reserveInference']>(async () => ({ allowed: true })),
      reconcileInference: vi.fn<BasicChatInferenceReservation['reconcileInference']>(async () => {}),
    } satisfies BasicChatInferenceReservation
    const { service, session } = await setupCompaction(
      async function* (prompt) {
        if (isSummaryPrompt(prompt)) yield text('Budgeted summary')
        else yield text('ok')
      },
      { reservation }
    )
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    const result = await service.compact({ sessionId: session.id, kind: 'manual' })
    expect(result).toMatchObject({ status: 'compacted' })
    expect(reservation.reserveInference).toHaveBeenCalledTimes(1)
    const [key, requestId, estimate, meter] = reservation.reserveInference.mock.calls[0]
    expect(key).toBe(session.id)
    expect(typeof requestId).toBe('string')
    expect(estimate.tokens).toBeGreaterThanOrEqual(OUTPUT_RESERVE_TOKENS)
    // The test provider carries no registry pricing, so the charge stays unmetered.
    expect(meter).toBe('unknown')
    expect(estimate.costMicros).toBeUndefined()
    expect(reservation.reconcileInference).toHaveBeenCalledTimes(1)
    expect(reservation.reconcileInference.mock.calls[0][0]).toBe(session.id)
    expect(reservation.reconcileInference.mock.calls[0][1]).toBe(requestId)
  })

  it('meters a subscription summary selection without a priced charge', async () => {
    const reservation = {
      reserveInference: vi.fn<BasicChatInferenceReservation['reserveInference']>(async () => ({ allowed: true })),
      reconcileInference: vi.fn<BasicChatInferenceReservation['reconcileInference']>(async () => {}),
    } satisfies BasicChatInferenceReservation
    const { service, session } = await setupCompaction(
      async function* (prompt) {
        if (isSummaryPrompt(prompt)) yield text('ok')
        else yield text('ok')
      },
      {
        reservation,
        resolveSummarySelection: () => ({ provider: subscriptionProviderId, modelId: 'chatgpt' }),
      }
    )
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    await service.compact({ sessionId: session.id, kind: 'manual' })
    expect(reservation.reserveInference.mock.calls[0][2]).toMatchObject({ costMicros: 0 })
    expect(reservation.reserveInference.mock.calls[0][3]).toBe('subscription')
  })

  it('persists the compaction baseline and recovers queued requests across a restart', async () => {
    const { service, session, store } = await setupCompaction(
      async function* (prompt) {
        if (isSummaryPrompt(prompt)) yield text('Restart summary')
        else yield text('ok')
      }
    )
    await service.send(command(session.id, 'x'.repeat(5000)))
    await settled(service, session.id)
    const first = await service.compact({ sessionId: session.id, kind: 'manual' })
    expect(first).toMatchObject({ status: 'compacted' })
    const beforeRestart = await store.read(session.id)
    expect(beforeRestart?.settings.compactionBaseline).toMatchObject({ tokens: expect.any(Number), usableTokens: expect.any(Number) })
    expect(typeof beforeRestart?.settings.compactionBaseline?.threadId).toBe('string')

    // Simulate accepted-while-busy requests that a restart must not lose.
    await store.queueCompaction(session.id, { kind: 'compaction', id: randomUUID(), createdAt: Date.now() })
    await store.queueCompaction(session.id, {
      kind: 'compaction',
      id: randomUUID(),
      createdAt: Date.now(),
      force: true,
      prompt: 'Forced after restart.',
    })
    // Restart: a fresh service over the same durable storage (its in-memory
    // compaction state is lost), with crash recovery over the rows.
    const restarted = new BasicChatRunService(
      store,
      new InferenceScheduler(),
      async () => ({ model: { chatStream: async function* (prompt: ModelMessage[]) {
        if (isSummaryPrompt(prompt)) yield text('Restart summary')
        else yield text('ok')
      }, paint: async () => [] }, concurrency: 1 }),
      vi.fn(),
      undefined,
      undefined,
      () => globalSettings
    )
    await store.recover()
    const result = await restarted.compact({ sessionId: session.id, kind: 'manual' })
    expect(result).toMatchObject({ status: 'compacted' })
    expect(await store.readQueuedCompactions(session.id)).toEqual([])
    const afterRestart = await store.read(session.id)
    expect(afterRestart?.messages.some((message) => message.isSummary)).toBe(true)
    expect(afterRestart?.messages.some((message) => message.generating)).toBe(false)
  })
})
it('defers renderer-owned work before a pending generation has a placeholder', async () => {
  const { service, session } = await setupCompaction(async function* () { yield text('unused') })
  await withSessionGenerationLock(session.id, async () => {
    expect(await service.compact({ sessionId: session.id, kind: 'manual', deferIfBusy: true }))
      .toEqual({ status: 'skipped', reason: 'busy' })
  })
})

it('accepts a renderer manual trigger on its running mirror before the summary finishes', async () => {
  const finish = gate()
  const { service, session, mirrorCompaction } = await setupCompaction(async function* (prompt) {
    if (isSummaryPrompt(prompt)) await finish.promise
    yield text('ok')
  })
  await service.send(command(session.id, 'x'.repeat(5000)))
  await settled(service, session.id)
  await vi.waitFor(() => expect(hasPendingSessionGeneration(session.id)).toBe(false))
  vi.doMock('@/app/renderer-application', () => ({ rendererApplication: {} }))
  vi.doMock('@/lib/utils', () => ({ getLogger: () => ({}) }))
  vi.doMock('@/settings-runtime', () => ({ settingsService: {} }))
  vi.doMock('@/stores/session/action-guard', () => ({ getSessionLockStateNow: async () => null }))
  vi.doMock('@/stores/session/message-queue', () => ({
    readConversationAnchorId: async () => undefined, hasQueuedWork: () => false,
  }))
  vi.doMock('@/stores/session/agent-mode', () => ({}))
  vi.doMock('@/stores/session/session-settings', () => ({}))
  vi.doMock('@/packages/token-estimation/row-history-service', () => ({}))
  vi.doMock('@/packages/token-estimation/policy', () => ({}))
  vi.doMock('@/packages/context-management/summary-generator', () => ({}))
  const { requestManualCompaction, runCompactionWithUIState } = await import('@/packages/context-management/compaction')
  let pending: ReturnType<typeof service.compact> | undefined
  vi.stubGlobal('window', { electronAPI: {
    mainInferenceScheduling: true,
    onBasicChatCompactionMirror: (listener: () => void) => {
      mirrorCompaction.mockImplementation(listener)
      return () => mirrorCompaction.mockReset()
    },
    invoke: (channel: string, payload: unknown) => {
      // canCompressNow checks the durable queue through the main client first.
      if (channel === BASIC_CHAT_RUNS.readQueue) return Promise.resolve({ entries: [] })
      expect(channel).toBe(BASIC_CHAT_RUNS.compact)
      pending = service.compact(payload)
      return pending
    },
  } })
  try {
    expect(await requestManualCompaction(session.id, { force: true, prompt: 'Keep paths' })).toBe('started')
    expect((await service.read(session.id))?.compaction?.status).toBe('running')
  } finally {
    finish.resolve()
    await pending
  }
  expect((await service.read(session.id))?.compaction?.status).toBe('completed')
  await expect(runCompactionWithUIState(session.id, {
    kind: 'automatic',
    pendingMessage: { id: randomUUID(), role: 'user', contentParts: [{ type: 'text', text: 'draft' }] },
  })).resolves.toMatchObject({ status: 'skipped', reason: 'not_needed' })
})
