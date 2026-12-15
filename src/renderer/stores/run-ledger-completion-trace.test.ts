import 'fake-indexeddb/auto'
import type { ModelStreamPart } from '@shared/models/types'
import type { Message, Session, SessionSettings } from '@shared/types'
import type { ToolSet } from 'ai'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  GenerationService,
  type GenerationServiceDependencies,
  GenerationRuntimeStore,
} from '@chatbox/core/generation'

const mocks = vi.hoisted(() => ({
  readSessionMessages: vi.fn(),
  stopMessageGeneration: vi.fn(),
  modifyMessageStore: vi.fn(),
  cancelTrackedJudgeReview: vi.fn(),
}))
vi.mock('@/platform', () => ({
  default: { type: 'desktop', reportRunSummary: vi.fn(), notifyRunStopped: vi.fn() },
}))
vi.mock('@/stores/run-tray-sync', () => ({ startRunTraySync: vi.fn() }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { sessions: { readSessionMessages: mocks.readSessionMessages } },
}))
vi.mock('@/stores/session/generation-cancellation', () => ({ stopMessageGeneration: mocks.stopMessageGeneration }))
vi.mock('@/stores/session/messages', () => ({ modifyMessage: mocks.modifyMessageStore }))
vi.mock('@/packages/executor-judge/judge-session', () => ({ cancelTrackedJudgeReview: mocks.cancelTrackedJudgeReview }))

interface PersistCall {
  via: 'persist' | 'modify'
  id: string
  generating: boolean | undefined
  finishReason: string | undefined
  checkpoint: boolean | undefined
}

function chunk(type: string, data: Record<string, unknown> = {}): ModelStreamPart<ToolSet> {
  return { type, ...data } as ModelStreamPart<ToolSet>
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('VITE_RUN_HISTORY', '1')
  vi.resetModules()
})

it('traces a multi-step Work Mode reply: final persist carries no checkpoint and the ledger settles completed', async () => {
  const { initializeRunLedger, observeRunReply } = await import('./run-history')

  const userMessage: Message = { id: 'user-1', role: 'user', contentParts: [{ type: 'text', text: 'Do work' }] }
  const replyMessage: Message = { id: 'assistant-1', role: 'assistant', generating: true, contentParts: [] }
  const session: Session = {
    id: 'session-1',
    name: 'Session',
    type: 'chat',
    messages: [userMessage, replyMessage],
  }
  const sessionSettings = { provider: 'openai', modelId: 'test-model' } satisfies SessionSettings

  const persistCalls: PersistCall[] = []
  const record = (via: PersistCall['via'], message: Message, checkpoint?: boolean) => {
    persistCalls.push({
      via,
      id: message.id,
      generating: message.generating,
      finishReason: message.finishReason,
      checkpoint,
    })
    const index = session.messages.findIndex((candidate) => candidate.id === message.id)
    if (index >= 0) session.messages[index] = message
  }

  // Verbatim copy of the CurrentGenerationService session-port wrappers so the
  // trace exercises the real adapter conditions against the real ledger.
  const sessionsPort = {
    getSessionContextSource: async () => ({
      header: session,
      // A continuation (appendToMessage) reads the reply itself as a candidate; the first send does not have one yet.
      candidateMessages: (() => {
        const live = session.messages.find((candidate) => candidate.id === replyMessage.id)
        return live && live.contentParts.length > 0 ? [userMessage, live] : [userMessage]
      })(),
      // Resolve the live reply from the session so a continuation sees the
      // paused tool-call part written by the previous round, not the stale seed.
      targetMessage: session.messages.find((candidate) => candidate.id === replyMessage.id) ?? replyMessage,
      beforeTarget: {
        userMessageCount: 1,
        lastUserMessageId: 'user-1',
        hasAssistantMessage: false,
        hasLegacyCommandHistory: false,
        sandboxSeedAttachments: [],
        fileResourceKeys: [],
      },
      compactionPoints: [],
    }),
    // Honor messageIds like the real port: the continuation checks that the stored reply is still the one it reviewed.
    readSessionMessages: async (request?: { messageIds?: string[] }) => ({
      messages: request?.messageIds
        ? session.messages.filter((candidate) => request.messageIds?.includes(candidate.id))
        : session.messages,
    }),
    isSessionMissingError: () => false,
    getSessionSettings: async () => sessionSettings,
    updateSessionSettings: async () => undefined,
    initializeTargetMessage: async (message: Message) => ({ ...message, generating: true, status: [] }),
    persistStreamingMessage: async (_sessionId: string, message: Message, options?: { checkpoint?: boolean }) => {
      record('persist', message, options?.checkpoint)
      if (!options?.checkpoint) await observeRunReply('session-1', message)
    },
    splitStreamingMessage: async () => false,
    insertMessageAfter: async () => undefined,
    updateStreamingCache: () => undefined,
    modifyMessage: async (_sessionId: string, message: Message, _refresh?: boolean, updateOnlyCache?: boolean) => {
      record('modify', message)
      if (
        !updateOnlyCache &&
        (message.generating ||
          (message.finishReason !== undefined && message.finishReason !== 'tool-calls') ||
          message.error ||
          message.errorCode !== undefined)
      ) {
        await observeRunReply('session-1', message)
      }
    },
    handleGenerationError: (_error: unknown, message: Message) => ({
      ...message,
      generating: false,
      status: [],
      error: 'trace-error',
    }),
  }

  let streamRound = 0
  const model = {
    name: 'Trace',
    modelId: 'test-model',
    isSupportVision: () => true,
    isSupportToolUse: () => true,
    isSupportSystemMessage: () => true,
    normalizeCompletedResponse: (parts: Message['contentParts']) => parts,
    chat: () => Promise.resolve({ contentParts: [] }),
    chatStream: async function* () {
      streamRound += 1
      if (streamRound === 1) {
        yield chunk('text-delta', { text: 'Checking. ' })
        yield chunk('tool-call', { toolCallId: 'tool-1', toolName: 'search', args: { query: 'q' } })
        throw { name: 'ToolCallLimitPausedError', toolCallId: 'tool-1', maxToolCalls: 5 }
      }
      yield chunk('text-delta', { text: 'Done. ' })
      yield chunk('finish', { finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    },
  } as never

  const runtime = new GenerationRuntimeStore()
  const dependencies = {
    sessions: sessionsPort,
    settings: { getSettings: () => ({}), updateSettings: () => undefined },
    models: {
      createModel: async () => model,
      createContext: async () => ({ model, context: {} }),
      createWithContext: async () => model,
    },
    preparation: {
      prepare: async (request: { signal: AbortSignal; messages: Message[]; targetMessageIndex: number }) => ({
        promptMessages: request.messages.slice(0, request.targetMessageIndex),
        coreMessages: [],
        tools: {},
        chatOptions: { signal: request.signal },
        infoParts: [],
        fallbackToolCallPart: undefined,
        attachmentPolicy: undefined,
      }),
    },
    tools: {
      buildToolsForPausedToolCall: async () => ({
        search: { execute: async () => ({ ok: true }) },
      }),
    },
    coordination: { runExclusive: (_id: string, op: () => Promise<void>) => op(), wakeBackgroundTaskFollowUps: () => undefined },
    runtime,
    blobs: { storeBlob: async () => undefined },
    attachments: {},
    capabilities: { supports: (key: string) => key === 'agent-mode' },
    host: {
      getConfig: async () => ({}),
      getKnowledgeBase: () => undefined,
      getWebBrowsing: () => false,
      getAgentModeEntry: () => ({ value: 'on', locked: false }),
      setAgentMode: async () => undefined,
      lockAgentMode: async () => undefined,
      afterMessageGenerated: vi.fn(),
      afterMessageFailed: vi.fn(),
      markFirstSuccessfulChatCompleted: () => undefined,
      createPictureStorageKey: () => 'key',
      now: Date.now,
    },
    analytics: {
      init: () => undefined,
      event: () => undefined,
      trackGenerate: () => undefined,
      trackSuggestionDecision: () => undefined,
      trackAgentModeSuggested: () => undefined,
      trackPauseAction: () => undefined,
      captureException: () => undefined,
    },
    logger: { log: () => undefined },
  } as unknown as GenerationServiceDependencies<unknown>

  const service = new GenerationService(dependencies)

  const ledger = await initializeRunLedger()
  const run = await ledger.start({ sessionId: 'session-1', userMessageId: 'user-1' })
  if (!run) throw new Error('Expected run')
  await ledger.linkReply(run.id, 'assistant-1')

  await service.orchestrate('session-1', { ...replyMessage }, { operationType: 'send_message' })
  expect((await ledger.get(run.id))?.status).toBe('waiting')

  await service.continuePausedToolCall('session-1', 'assistant-1', 'tool-1')

  const final = persistCalls.filter((call) => call.via === 'persist').at(-1)!
  expect(final.id).toBe('assistant-1')
  expect(final.checkpoint).toBeUndefined()
  expect(final.generating).toBe(false)
  expect(final.finishReason).toBe('stop')
  expect(persistCalls.some((call) => call.checkpoint === true && call.generating === false)).toBe(false)
  expect((await ledger.get(run.id))?.status).toBe('completed')
})