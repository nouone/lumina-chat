/**
 * Executor-Judge Phase 2: automatic review trigger (renderer).
 *
 * The pure eligibility and target-selection rules live in the host-safe shared
 * module so the main-host run service evaluates the same rules. This file is
 * the renderer hook for the flag-off generation lifecycle.
 */

import { getMessageText } from '@shared/utils/message'
import { rendererApplication } from '@/app/renderer-application'
import { readQueuedWork } from '../queue-projection'
import { getSessionSettings } from '@/stores/session/session-settings'
import { isSessionGenerating } from '@/stores/sessionActivityStore'
import { getJudgeSessionController, type ExecutorJudgeMode } from './judge-session'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'
import { upsertExecutorJudgePart } from './judge-parts'
import {
  decideAutoReview,
  selectReviewTarget,
  type AutoReviewDecision,
  type AutoReviewInput,
  type AutoReviewSkipReason,
} from '@shared/executor-judge/auto-review'

export { decideAutoReview, selectReviewTarget }
export type { AutoReviewDecision, AutoReviewInput, AutoReviewSkipReason }

const reviewedMessages = new Set<string>()
const inFlightSessions = new Set<string>()

export interface AutoReviewResult extends AutoReviewDecision {
  messageId?: string
  mode?: ExecutorJudgeMode
}

/**
 * Generation-completion entry point. Resolves as soon as the decision is
 * made; the review itself runs in the background and reports through message
 * content parts. Never throws: a failed skip or start is a silent no-op so
 * the generation lifecycle is unaffected.
 */
export async function maybeAutoReviewAfterGeneration(sessionId: string): Promise<AutoReviewResult> {
  try {
    const source = await rendererApplication.sessions.getSessionHeader(sessionId)
    if (!source) return { triggered: false, reason: 'not-chat' }
    const header = source.header

    const page = await rendererApplication.sessions.readSessionTranscriptWindow({
      sessionId,
      expectedRevision: source.revision,
      limit: 20,
      maxBytes: 2 * 1024 * 1024,
      origin: 'tail',
    })
    const rows = (page?.messages ?? []).map((row) => row.message)
    const target = selectReviewTarget(rows)

    const settings = await getSessionSettings(sessionId, header)
    const controller = getJudgeSessionController(sessionId)
    const key = target ? `${sessionId}:${target.reply.id}` : ''
    const queued = await readQueuedWork(sessionId)
    const decision = decideAutoReview({
      sessionType: header.type,
      reply: target?.reply ?? null,
      prompt: target?.prompt,
      judge: settings?.executorJudge,
      controllerRunning: controller.isRunning,
      generating: isSessionGenerating(sessionId),
      queued,
      alreadyReviewed: key !== '' && reviewedMessages.has(key),
    })
    if (!decision.triggered || !target) return decision
    if (inFlightSessions.has(sessionId)) return { triggered: false, reason: 'busy' }

    const mode: ExecutorJudgeMode = settings?.executorJudge?.mode === 'autonomous' ? 'autonomous' : 'supervised'
    // Flag on: the main-host service owns the review lifecycle (durable record,
    // tools and projection); the renderer only requests the start.
    const client = mainBasicChatClient()
    if (client) {
      const started = await client.judgeStart({ sessionId, replyMessageId: target.reply.id, mode })
      return started.status === 'started'
        ? { triggered: true, messageId: target.reply.id, mode }
        : { triggered: false, reason: 'busy' }
    }
    reviewedMessages.add(key)
    inFlightSessions.add(sessionId)
    controller.setSessionSettings(settings ?? {})
    void controller
      .review({
        sessionId,
        replyId: target.reply.id,
        taskText: target.taskText,
        executorText: getMessageText(target.reply, true, false),
        allowWorkspaceTools: target.reply.contentParts.some((part) => part.type === 'tool-call'),
        mode,
        onPartUpdate: (update) => {
          void upsertExecutorJudgePart(sessionId, target.reply.id, update).catch(() => {})
        },
      })
      .catch(() => {})
      .finally(() => {
        inFlightSessions.delete(sessionId)
      })
    return { triggered: true, messageId: target.reply.id, mode }
  } catch {
    return { triggered: false, reason: 'no-reply' }
  }
}

export function _resetAutoReviewStateForTests(): void {
  reviewedMessages.clear()
  inFlightSessions.clear()
}
