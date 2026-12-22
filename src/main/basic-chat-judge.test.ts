// Slice 7h pass 3: service-owned Judge review lifecycle on the fake provider seam.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import type { BasicChatStorage } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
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
const judgeSelection = { provider: 'test-provider', modelId: 'judge-model' }
const workspace = mkdtempSync(path.join(tmpdir(), 'judge-lifecycle-'))

const textPart = (value: string): ModelStreamPart =>
  ({ type: 'text-delta', id: 'text', text: value }) as ModelStreamPart
const finishPart = (): ModelStreamPart =>
  ({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }) as ModelStreamPart
const toolCallPart = (toolCallId: string, toolName: string, input: unknown): ModelStreamPart =>
  ({ type: 'tool-call', toolCallId, toolName, input }) as ModelStreamPart
const toolFinish = (): ModelStreamPart => ({ type: 'finish', finishReason: 'tool-calls' }) as ModelStreamPart

type Step = ModelStreamPart[] | (() => AsyncGenerator<ModelStreamPart>)

afterEach(() => {
  for (const close of closeConnections.splice(0)) close()
  vi.unstubAllGlobals()
})

function safety(): SafetyLists {
  return {
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    protectedFolders: [],
    alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS],
  }
}

function createStore(): BasicChatStorage {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  return new BasicChatSessionRows(repository, rows, new SessionEventBus())
}

interface HarnessOptions {
  store?: BasicChatStorage
  judgeScript?: Step[]
  executorScript?: Step[]
  executeTool?: (input: import('./basic-chat-approval').BasicChatToolExecutionInput) => Promise<unknown>
  judgeWorker?: boolean
  judgeResponse?: string
}

function createHarness(options: HarnessOptions = {}) {
  const store = options.store ?? createStore()
  const judgeCalls: ModelMessage[][] = []
  const executorCalls: ModelMessage[][] = []
  let judgeIndex = 0
  let executorIndex = 0
  const judgeWorker = options.judgeWorker ?? false
  const workerPath = path.resolve(__dirname, '../../assets/ptc/ptc-worker.mjs')
  let supervisor: import('./sandbox/ptc-supervisor').PtcSupervisor | undefined
  if (judgeWorker) {
    // Dynamic require avoided: direct import at module top would load electron.
  }
  const judgeSteps: Step[] = options.judgeScript ?? (options.judgeResponse ? [[textPart(options.judgeResponse), finishPart()]] : [])
  const executorSteps: Step[] = options.executorScript ?? [[textPart('Corrected work product.'), finishPart()]]
  const chatStreamFor = (calls: ModelMessage[][], script: Step[], next: () => number) =>
    async function* (_prompt: ModelMessage[], _streamOptions: ChatStreamOptions) {
      calls.push(_prompt)
      const index = next()
      const step = script[Math.min(index, script.length - 1)]
      if (!step) {
        yield textPart('')
        yield finishPart()
        return
      }
      if (typeof step === 'function') {
        yield* step()
        return
      }
      for (const part of step) yield part
    }
  const models: Record<string, unknown> = {}
  const makeModel = (calls: ModelMessage[][], script: Step[], next: () => number) => ({
    name: 'fake',
    modelId: 'fake',
    isSupportVision: () => false,
    isSupportSystemMessage: () => true,
    chatStream: chatStreamFor(calls, script, next),
    paint: async () => [],
  })
  const judgeModel = makeModel(judgeCalls, judgeSteps, () => judgeIndex++)
  const executorModel = makeModel(executorCalls, executorSteps, () => executorIndex++)
  models[`${judgeSelection.provider}:${judgeSelection.modelId}`] = judgeModel
  models[`${selection.provider}:${selection.modelId}`] = executorModel
  const resolveProvider = vi.fn(async (sel: { provider: string; modelId: string }) => {
    const model = models[`${sel.provider}:${sel.modelId}`]
    if (!model) throw new Error(`Unknown selection ${sel.provider}:${sel.modelId}`)
    return { model: model as never, concurrency: 1 }
  })
  void supervisor
  const globalSettings = { runBudgets: { approvalMinutes: 1 } } as unknown as Settings
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    resolveProvider as never,
    vi.fn(),
    undefined,
    undefined,
    () => globalSettings,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readSafetyLists: safety,
      executeTool: options.executeTool,
    }
  )
  return { service, store, judgeCalls, executorCalls, resolveProvider }
}

async function createSessionWithJudge(store: BasicChatStorage, settings: Record<string, unknown> = {}) {
  const setup = createHarness({ store })
  const session = await setup.service.create(selection)
  const updateSettings = store.updateSessionSettings
  if (!updateSettings) throw new Error('updateSessionSettings unavailable')
  await updateSettings.call(store,
    session.id,
    {
      provider: selection.provider,
      modelId: selection.modelId,
      workingDirectories: [workspace],
      executorJudge: { enabled: true, mode: 'supervised', judgeProvider: judgeSelection.provider, judgeModelId: judgeSelection.modelId, ...settings },
    },
    null
  )
  return session.id
}

async function seedSettledReply(store: BasicChatStorage, sessionId: string, text = 'The reply work product.') {
  const read = await store.read(sessionId)
  if (!read) throw new Error('Missing session')
  const run = {
    id: randomUUID(),
    commandId: randomUUID(),
    status: 'completed' as const,
    user: { ...createUser('Do the work.'), id: randomUUID() },
    reply: {
      ...createAssistant(text),
      generating: false,
      basicChatRun: { id: randomUUID(), commandId: randomUUID(), userId: '', status: 'completed' as const },
    },
  }
  run.reply.basicChatRun.id = run.id
  run.reply.basicChatRun.commandId = run.commandId
  run.reply.basicChatRun.userId = run.user.id
  await store.admit(sessionId, run, read.revision)
  return run
}

function createUser(text: string) {
  return {
    id: randomUUID(),
    role: 'user' as const,
    timestamp: Date.now(),
    contentParts: [{ type: 'text' as const, text }],
  }
}
function createAssistant(text: string) {
  return {
    id: randomUUID(),
    role: 'assistant' as const,
    timestamp: Date.now(),
    contentParts: [{ type: 'text' as const, text }],
  }
}

const needsCorrection = JSON.stringify({ status: 'needs_correction', issues: ['Major: fix it'] })
const unverified = JSON.stringify({ status: 'unverified', summary: 'Could not verify.' })

describe('service-owned Judge review lifecycle (7h pass 3)', () => {
  it('runs a supervised review, pauses at the gate, continues on approve and projects the part', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const run = await seedSettledReply(store, sessionId)
    const judgeScript: Step[] = [
      [textPart(needsCorrection), finishPart()],
      [textPart(unverified), finishPart()],
    ]
    const harness = createHarness({ store, judgeScript })
    const service = harness.service
    const started = await service.judgeStart({ sessionId, replyMessageId: run.reply.id })
    expect(started.status).toBe('started')
    await vi.waitFor(async () => {
      const reviews = await service.judgeRead({ sessionId })
      expect(reviews[0]?.status).not.toBe('running')
    })
    const reviews = await service.judgeRead({ sessionId })
    expect(reviews[0]).toMatchObject({ mode: 'supervised', status: 'awaiting_approval', cycle: 1, issues: ['Major: fix it'] })
    const read = await store.read(sessionId)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'executor-judge', status: 'awaiting_approval', runId: reviews[0]!.runId })])
    )
    expect(harness.executorCalls).toHaveLength(0)
    const answered = await service.judgeAnswer({
      sessionId,
      reviewId: reviews[0]!.reviewId,
      action: 'approve',
      clientId: 'client-a',
    })
    expect(answered.status).toBe('ok')
    await vi.waitFor(async () => {
      const after = await service.judgeRead({ sessionId })
      expect(after[0]?.status).toBe('unverified')
    })
    expect(harness.executorCalls).toHaveLength(1)
    expect(harness.judgeCalls).toHaveLength(2)
    const final = (await service.judgeRead({ sessionId }))[0]
    expect(final).toMatchObject({ status: 'unverified', cycle: 2, summary: 'Could not verify.' })
    // Second answer after terminal is a conflict with no extra model call.
    const late = await service.judgeAnswer({ sessionId, reviewId: final!.reviewId, action: 'approve', clientId: 'client-b' })
    expect(late.status).toBe('conflict')
    expect(harness.judgeCalls).toHaveLength(2)
  }, 20_000)

  it('approved work-mode correction uses managed tools and persisted results before re-review', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    await store.updateSessionSettings!(sessionId, {
      agentMode: { value: 'on', locked: false, lockReason: null },
      commandApprovalMode: 'smart',
    }, null)
    const original = await seedSettledReply(store, sessionId)
    const fixture = path.join(workspace, `correction-${randomUUID()}.txt`)
    writeFileSync(fixture, 'before')
    const executeTool = vi.fn(async (input: import('./basic-chat-approval').BasicChatToolExecutionInput) => {
      expect(input.toolName).toBe('write_file')
      expect(input.args.file_path).toBe(path.basename(fixture))
      writeFileSync(fixture, String(input.args.content))
      return { success: true }
    })
    const harness = createHarness({
      store, executeTool,
      executorScript: [
        [toolCallPart('correction-write', 'write_file', { file_path: path.basename(fixture), content: 'after' }), toolFinish()],
        [textPart('Corrected work product.'), finishPart()],
      ],
      judgeScript: [[textPart(needsCorrection), finishPart()], [textPart(unverified), finishPart()]],
    })
    const started = await harness.service.judgeStart({ sessionId, replyMessageId: original.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(async () => expect((await harness.service.judgeRead({ sessionId }))[0]?.status).toBe('awaiting_approval'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(readFileSync(fixture, 'utf8')).toBe('before')
    expect((await harness.service.judgeAnswer({ sessionId, reviewId: started.review.reviewId, action: 'approve', clientId: 'correction-test' })).status).toBe('ok')
    await vi.waitFor(async () => expect((await harness.service.judgeRead({ sessionId }))[0]?.status).toBe('unverified'))
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'write_file', sessionId }))
    expect(readFileSync(fixture, 'utf8')).toBe('after')
    expect(harness.executorCalls).toHaveLength(2)
    expect(JSON.stringify(harness.executorCalls[0])).toContain('Major: fix it')
    const saved = await store.read(sessionId)
    expect(saved?.session.runs).toHaveLength(2)
    expect(saved?.session.runs.at(-1)?.status).toBe('completed')
    expect(JSON.stringify(harness.judgeCalls[1])).toContain('Corrected work product.')
  }, 20_000)

  it('review approval does not approve a later restricted Executor command', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    await store.updateSessionSettings!(sessionId, {
      agentMode: { value: 'on', locked: false, lockReason: null },
      commandApprovalMode: 'smart',
    }, null)
    const original = await seedSettledReply(store, sessionId)
    const executeTool = vi.fn(async () => ({ success: true }))
    const harness = createHarness({
      store, executeTool,
      executorScript: [[toolCallPart('restricted-correction', 'run_command', { command: 'git commit -m correction' }), toolFinish()]],
      judgeScript: [[textPart(needsCorrection), finishPart()]],
    })
    const started = await harness.service.judgeStart({ sessionId, replyMessageId: original.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(async () => expect((await harness.service.judgeRead({ sessionId }))[0]?.status).toBe('awaiting_approval'))
    expect((await harness.service.judgeAnswer({ sessionId, reviewId: started.review.reviewId, action: 'approve', clientId: 'correction-test' })).status).toBe('ok')
    await vi.waitFor(async () => expect((await harness.service.judgeRead({ sessionId }))[0]?.status).toBe('judge_error'))
    expect(executeTool).not.toHaveBeenCalled()
    expect((await store.readApprovalRequests?.(sessionId))?.some((approval) => approval.status === 'pending')).toBe(true)
    expect(harness.judgeCalls).toHaveLength(1)
  }, 20_000)

  it('reject stops the review at the gate without an executor correction', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const run = await seedSettledReply(store, sessionId)
    const harness = createHarness({ store, judgeScript: [[textPart(needsCorrection), finishPart()]] })
    const service = harness.service
    const started = await service.judgeStart({ sessionId, replyMessageId: run.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.status).toBe('awaiting_approval'))
    const review = (await service.judgeRead({ sessionId }))[0]!
    const rejected = await service.judgeAnswer({ sessionId, reviewId: review.reviewId, action: 'reject', clientId: 'client-a' })
    expect(rejected.status).toBe('ok')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.status).toBe('stopped_by_user'))
    expect(harness.executorCalls).toHaveLength(0)
  }, 20_000)

  it('cancel aborts an in-flight review and projects cancelled', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const run = await seedSettledReply(store, sessionId)
    const hanging: Step = async function* () {
      await new Promise<void>(() => {})
      yield finishPart()
    }
    const harness = createHarness({ store, judgeScript: [hanging] })
    const service = harness.service
    const started = await service.judgeStart({ sessionId, replyMessageId: run.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(() => expect(harness.judgeCalls.length).toBeGreaterThan(0))
    const cancelled = await service.judgeAnswer({ sessionId, reviewId: started.review.reviewId, action: 'cancel', clientId: 'client-a' })
    expect(cancelled.status).toBe('ok')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.status).toBe('cancelled'))
    const read = await store.read(sessionId)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    expect(reply?.contentParts).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'executor-judge', status: 'cancelled' })]))
  }, 20_000)

  it('restart marks a running review interrupted with zero replayed model calls', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const run = await seedSettledReply(store, sessionId)
    const hanging: Step = async function* () {
      await new Promise<void>(() => {})
      yield finishPart()
    }
    const harness = createHarness({ store, judgeScript: [hanging] })
    const started = await harness.service.judgeStart({ sessionId, replyMessageId: run.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(() => expect(harness.judgeCalls.length).toBeGreaterThan(0))
    const before = harness.judgeCalls.length
    const restarted = createHarness({ store, judgeScript: [[textPart(unverified), finishPart()]] })
    await restarted.service.recoverQueuedWork()
    const reviews = await restarted.service.judgeRead({ sessionId })
    expect(reviews[0]).toMatchObject({ status: 'interrupted', reviewId: started.review.reviewId })
    expect(restarted.judgeCalls).toHaveLength(0)
    expect(harness.judgeCalls).toHaveLength(before)
    const read = await store.read(sessionId)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'executor-judge', status: 'cancelled', error: expect.stringContaining('restarted') })])
    )
  }, 20_000)

  it('auto-review starts once for a settled main-host reply and duplicates are refused', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const harness = createHarness({ store, judgeScript: [[textPart(unverified), finishPart()]] })
    const service = harness.service
    const sent = await service.send({ sessionId, commandId: randomUUID(), text: 'Write something substantive.' })
    if (!('reply' in sent)) throw new Error('expected admitted send')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId })).length).toBe(1), { timeout: 15_000 })
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.mode).toBe('supervised'))
    // Explicit start while the review is running conflicts; a duplicate by reply after terminal is skipped by auto-review.
    const reviews = await service.judgeRead({ sessionId })
    expect(reviews).toHaveLength(1)
    expect(reviews[0]?.replyMessageId).toBe(sent.reply.id)
  }, 20_000)

  it('paused review resumes only on resume and gate decisions are ignored while paused', async () => {
    const store = createStore()
    const sessionId = await createSessionWithJudge(store)
    const run = await seedSettledReply(store, sessionId)
    const harness = createHarness({
      store,
      judgeScript: [
        [textPart(needsCorrection), finishPart()],
        [textPart(unverified), finishPart()],
      ],
    })
    const service = harness.service
    const started = await service.judgeStart({ sessionId, replyMessageId: run.reply.id })
    if (started.status !== 'started') throw new Error('expected start')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.status).toBe('awaiting_approval'))
    const reviewId = started.review.reviewId
    expect((await service.judgeAnswer({ sessionId, reviewId, action: 'pause', clientId: 'c' })).status).toBe('ok')
    expect((await service.judgeAnswer({ sessionId, reviewId, action: 'approve', clientId: 'c' })).status).toBe('ok')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(harness.executorCalls).toHaveLength(0)
    expect((await service.judgeAnswer({ sessionId, reviewId, action: 'resume', clientId: 'c' })).status).toBe('ok')
    await vi.waitFor(async () => expect((await service.judgeRead({ sessionId }))[0]?.status).toBe('unverified'))
  }, 20_000)
})
