import {
  type CompactionRequest,
  type CompactionRunOptions,
  CompactionService,
  type CompactionServiceResult,
  getRequestOverheadBeyond,
  isAutoCompactionEnabled,
  type RequestOverheadTokens,
} from '@chatbox/core/application/context'
import { hasPendingSessionGeneration, withSessionGenerationLock } from '@chatbox/core/generation'
import type { SessionLockState } from '@chatbox/core/session/action-gates'
import type { Message } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { mainBasicChatClient } from '../basic-chat-run-client'
import { v4 as uuidv4 } from 'uuid'
import { rendererApplication } from '@/app/renderer-application'
import { getLogger } from '@/lib/utils'
import { settingsService } from '@/settings-runtime'
import { setCompactionUIState } from '@/stores/atoms/compactionAtoms'
import { getSessionLockStateNow } from '@/stores/session/action-guard'
import { getSessionAgentModeEntry } from '@/stores/session/agent-mode'
import { readConversationAnchorId, enqueueCompactionRequest } from '@/stores/session/message-queue'
import { readQueuedWork } from '../queue-projection'
import { getSessionSettings } from '@/stores/session/session-settings'
import { rendererTokenEstimation } from '../token-estimation/row-history-service'
import { resolveTokenEstimationPolicy } from '../token-estimation/policy'
import { getCompactionContext } from './compaction-context'
import { resolveCompactionBudget } from './compaction-detector'
import { calibrateContextTokens, findEngineContextAnchor } from './engine-context-anchor'
import { getConfiguredContextWindow, getEffectiveMaxOutputTokens } from './context-pressure'
import { generateSummaryWithStream } from './summary-generator'
const log = getLogger('compaction')

/** Stable 32-bit fingerprint of a conversation, rendered base36. */
function hashConversation(messages: readonly Message[]): string {
  let hash = 0
  for (const message of messages) {
    for (let i = 0; i < message.id.length; i++) {
      hash = (hash << 5) - hash + message.id.charCodeAt(i)
      hash &= hash
    }
  }
  return Math.abs(hash).toString(36)
}

/**
 * Stub for the LLM endpoint call that runs before compaction summarizes the
 * conversation. Replace the body with `createModel(...)` / `model.chat(...)`
 * once the endpoint is decided.
 *
 * `input.messages` is exactly the set the summary is about to cover.
 * Do not set `conversationCacheKey` on the real call: this is a side task that
 * talks about the conversation, and reusing the chat's cache key would force a
 * full re-prefill on the next real turn.
 */
async function preCompactionCall(input: {
  sessionId: string
  messages: Message[]
  abortSignal?: AbortSignal
}): Promise<void> {
  if (input.abortSignal?.aborted) return
  log.log('info', 'Pre-compaction call stub', {
    sessionId: input.sessionId,
    conversationId: `compact:${input.sessionId}`,
    conversationHash: hashConversation(input.messages),
    messageCount: input.messages.length,
  })
}

/**
 * Stub for the LLM endpoint call that runs after a compaction has committed.
 * Replace the body with `createModel(...)` / `model.chat(...)` once the
 * endpoint is decided.
 *
 * Reached only for a committed compaction: a `skipped` (stale path/busy),
 * `cancelled` or `failed` run never calls this. Same cache-key rule as
 * preCompactionCall — this is a side task about the conversation.
 */
async function postCompactionCall(
  sessionId: string,
  result: Extract<CompactionServiceResult, { status: 'compacted' }>
): Promise<void> {
  log.log('info', 'Post-compaction call stub', {
    sessionId,
    conversationId: `compact:${sessionId}`,
    summaryMessageId: result.summaryMessageId,
    boundaryMessageId: result.coverage.boundaryMessageId,
    summaryLength: result.summary.length,
    revision: result.revision,
  })
}

// Engine-anchored context size for the compaction decision; falls back to the
// raw estimate whenever the conversation has no completed engine-measured
// reply for this model yet (fresh chat, switched model, deleted history).
async function calibrateCompactionTokens(params: {
  sessionId: string
  modelId: string
  model?: { provider: string; modelId: string }
  estimated: number
  draftTokens: number
}): Promise<number> {
  try {
    const page = await rendererApplication.sessions.readSessionTranscriptWindow({
      sessionId: params.sessionId,
      limit: 40,
      maxBytes: 2 * 1024 * 1024,
      origin: 'tail' as const,
    })
    const messages = (page?.messages || []).map((row: { message: Message }) => row.message)
    const anchor = findEngineContextAnchor(messages, params.modelId)
    if (!anchor) return params.estimated
    const { tokens } = calibrateContextTokens({
      messages,
      model: params.model as never,
      anchor,
      estimatedTokens: params.estimated,
      // The draft is not in the transcript; add its already-estimated size.
      pendingTokens: params.draftTokens,
    })
    return tokens
  } catch (error) {
    log.warn('Engine-anchored compaction estimate failed, using raw estimate', { sessionId: params.sessionId, error })
    return params.estimated
  }
}

const compactionService = new CompactionService({
  sessions: {
    getSessionHeader: (sessionId) => rendererApplication.sessions.getSessionHeader(sessionId),
    getSessionContextSource: (request) => rendererApplication.sessions.getSessionContextSource(request),
    getSessionSettings: (sessionId, session) => getSessionSettings(sessionId, session),
    commitSessionCompaction: (sessionId, operation) =>
      rendererApplication.sessions.commitSessionCompaction(sessionId, operation),
  },
  settings: settingsService,
  policy: {
    async measure({ sessionId, header: session, sessionSettings, globalSettings, pendingMessage, requestOverhead }) {
      const providerId = session.settings?.provider ?? globalSettings.defaultChatModel?.provider
      const modelId = session.settings?.modelId ?? globalSettings.defaultChatModel?.model
      if (!modelId) return null

      try {
        const model = providerId ? { provider: providerId, modelId } : undefined
        const policy = await resolveTokenEstimationPolicy(
          { ...sessionSettings, provider: providerId, modelId },
          getSessionAgentModeEntry(sessionId, session).value === 'on'
        )
        const estimate = await rendererTokenEstimation.estimate({
          sessionId,
          constructedMessage: pendingMessage,
          model,
          maxContextMessageCount: sessionSettings.maxContextMessageCount,
          modelSupportToolUseForFile: policy.modelSupportToolUseForFile ?? false,
          sandboxMode: policy.sandboxMode,
          language: globalSettings.language,
        })
        const budget = resolveCompactionBudget(
          modelId,
          { compactionThreshold: globalSettings.compactionThreshold },
          getConfiguredContextWindow(globalSettings, providerId, modelId),
          getEffectiveMaxOutputTokens(globalSettings, providerId, modelId, sessionSettings.maxTokens)
        )
        // The estimate counts the history only; tools and every extra instruction sit outside it.
        const estimated = estimate.totalTokens + getRequestOverheadBeyond(requestOverhead)
        // The cl100k estimate overshoots a Qwen-class engine's real prompt by
        // 15-20% on long contexts, which fires compaction early. When the
        // engine has measured this conversation, anchor to its exact number.
        const tokens = await calibrateCompactionTokens({
          sessionId,
          modelId,
          model,
          estimated,
          draftTokens: estimate.currentInputTokens,
        })
        return budget ? { tokens, budget } : null
      } catch (error) {
        log.warn('Failed to estimate automatic compaction input', { sessionId, error })
        return null
      }
    },
    getCompactionContext(session, sessionSettings, pendingMessage) {
      return getCompactionContext(session, sessionSettings, pendingMessage)
    },
  },
  summaries: {
    generate: async (input) => {
      await preCompactionCall(input)
      return generateSummaryWithStream(input)
    },
  },
  logger: {
    log(level, message, context) {
      log.log(level, message, context)
    },
  },
  createId: uuidv4,
})

export interface ManualCompactionOptions {
  force?: boolean
  prompt?: string
}

/**
 * `started` — the session was free and compression runs in the background.
 * `queued` — the request was persisted in the session queue. The remaining outcomes mean
 * the request was not accepted and the caller still holds it.
 */
export type ManualCompactionOutcome = 'started' | 'queued' | 'queue-full' | 'queue-failed'

export { isAutoCompactionEnabled }

export function isCompactionInProgress(sessionId: string): boolean {
  return compactionService.isInProgress(sessionId)
}

export function needsCompaction(sessionId: string): Promise<boolean> {
  return compactionService.needsCompaction(sessionId)
}

export function recordRequestOverhead(sessionId: string, overhead: RequestOverheadTokens): void {
  compactionService.recordRequestOverhead(sessionId, overhead)
}

export async function runCompactionWithUIState(
  sessionId: string,
  request: CompactionRequest,
  options: CompactionRunOptions = {}
): Promise<CompactionServiceResult> {
  const client = mainBasicChatClient()
  if (!client) return compactWithUIState(sessionId, request, options)
  const signal = options.abortSignal
  if (signal?.aborted) return { status: 'cancelled' }
  const commandId = uuidv4()
  const cancel = () => {
    void client.cancel(commandId).catch((error) => log.warn('Compaction cancellation failed', { error }))
  }
  if (request.kind === 'generation') signal?.addEventListener('abort', cancel, { once: true })
  try {
    const result = await client.compact({
      sessionId,
      commandId,
      deferIfBusy: true,
      prompt: options.prompt,
      ...(request.kind === 'automatic'
        ? { kind: request.kind, pendingText: request.pendingMessage && getMessageText(request.pendingMessage) }
        : request),
    })
    return result.status === 'queued' ? { status: 'skipped', reason: 'busy' } : result
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

/**
 * Conversation-state checks shared by admission and the locked decision.
 * Generation turn ownership is checked separately before acquiring the lock.
 */
async function canCompressNow(sessionId: string, locks: SessionLockState | null): Promise<boolean> {
  if (await readQueuedWork(sessionId)) return false
  if (!locks) return true
  return !locks.anyReplyGenerating && !locks.compactionRunning && !locks.awaitingPauseDecision
}

function enqueueManualCompaction(
  sessionId: string,
  request: { prompt?: string; force?: boolean },
  conversationAnchorId?: string
): ManualCompactionOutcome {
  const result = enqueueCompactionRequest(sessionId, request, conversationAnchorId)
  if (result === 'queued') return 'queued'
  return result === 'full' ? 'queue-full' : 'queue-failed'
}

/**
 * Start a compression the user asked for, or queue it when the session is busy.
 *
 * A compression rewrites the conversation prefix, so it must not run while a
 * reply streams into the same conversation: the summary would cover a
 * half-written answer, and that reply would keep writing past the boundary the
 * summary already covers. A busy session therefore queues the request, which
 * then runs in its turn through the session queue.
 */
export async function requestManualCompaction(
  sessionId: string,
  options: ManualCompactionOptions = {}
): Promise<ManualCompactionOutcome> {
  const locks = await getSessionLockStateNow(sessionId)
  const request = { prompt: options.prompt, force: options.force === true }
  // Recorded before the lock is taken: the request is bound to the conversation
  // the user confirmed it in, not to whatever the session looks like later.
  const conversationAnchorId = await readConversationAnchorId(sessionId)
  // Accepted submissions can own the generation turn before their placeholder
  // appears. Check ownership only before acquiring our own turn.
  const client = mainBasicChatClient()
  if ((!client && hasPendingSessionGeneration(sessionId)) || !(await canCompressNow(sessionId, locks))) {
    return enqueueManualCompaction(sessionId, request, conversationAnchorId)
  }

  if (client) {
    // Resolve on our own running projection, without waiting for the summary.
    const commandId = uuidv4()
    return new Promise<ManualCompactionOutcome>((resolve, reject) => {
      const unsubscribe = window.electronAPI?.onBasicChatCompactionMirror?.((event) => {
        if (event.sessionId === sessionId && event.compaction.id === commandId && event.compaction.status === 'running') {
          resolve('started')
        }
      })
      void client.compact({
        sessionId, commandId, conversationAnchorId, deferIfBusy: true,
        kind: request.force ? 'manual' : 'automatic', ...request,
      }).then((result) => {
        if (result.status === 'skipped' && result.reason === 'busy') {
          resolve(enqueueManualCompaction(sessionId, request, conversationAnchorId))
        } else {
          resolve(result.status === 'queued' ? 'queued' : 'started')
        }
      }).catch(reject).finally(() => unsubscribe?.())
    })
  }
  return runAcceptedCompaction(sessionId, options, request, conversationAnchorId)
}

async function runAcceptedCompaction(
  sessionId: string,
  options: ManualCompactionOptions,
  request: { prompt?: string; force?: boolean },
  conversationAnchorId?: string
): Promise<ManualCompactionOutcome> {
  // Resolve the acceptance decision independently of the summary lifetime;
  // subsequent sends still wait for the complete generation turn.
  return new Promise((resolve, reject) => {
    let started = false
    const action = withSessionGenerationLock(sessionId, async () => {
      if (!(await canCompressNow(sessionId, await getSessionLockStateNow(sessionId)))) {
        resolve(enqueueManualCompaction(sessionId, request, conversationAnchorId))
        return
      }
      started = true
      resolve('started')
      await runCompactionWithUIState(
        sessionId,
        { kind: options.force ? 'manual' : 'automatic' },
        { prompt: options.prompt }
      )
    })

    void action.catch((error: unknown) => {
      if (!started) {
        reject(error)
        return
      }
      setCompactionUIState(sessionId, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        retryPrompt: options.prompt,
      })
      log.log('error', 'Manual compaction could not run', { error })
    })
  })
}

async function compactWithUIState(
  sessionId: string,
  request: CompactionRequest,
  options: CompactionRunOptions
): Promise<CompactionServiceResult> {
  if (compactionService.isInProgress(sessionId)) return { status: 'skipped', reason: 'busy' }
  if (options.abortSignal?.aborted) return { status: 'cancelled' }
  let started = false
  const result = await compactionService.run(sessionId, request, {
    ...options,
    onStart: () => {
      started = true
      setCompactionUIState(sessionId, {
        status: 'running',
        error: null,
        streamingText: '',
        summaryMessageId: null,
      })
      options.onStart?.()
    },
    onStreamUpdate: (text) => {
      setCompactionUIState(sessionId, { streamingText: text })
      options.onStreamUpdate?.(text)
    },
  })
  if (!started) return result
  switch (result.status) {
    case 'compacted':
      setCompactionUIState(sessionId, {
        status: 'completed',
        error: null,
        streamingText: '',
        summaryMessageId: result.summaryMessageId,
      })
      // Best-effort: a post-compaction side call must never turn a committed
      // compaction into a failed one for the caller.
      try {
        await postCompactionCall(sessionId, result)
      } catch (error) {
        log.warn('Post-compaction call failed', { sessionId, error })
      }
      break
    case 'failed':
      setCompactionUIState(sessionId, {
        status: 'failed',
        error: result.failure.message,
        streamingText: '',
        summaryMessageId: null,
        retryPrompt: options.prompt,
      })
      break
    case 'skipped':
    case 'cancelled':
      setCompactionUIState(sessionId, {
        status: 'idle',
        error: null,
        streamingText: '',
        summaryMessageId: null,
      })
      break
  }
  return result
}
