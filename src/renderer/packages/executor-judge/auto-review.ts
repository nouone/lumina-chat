/**
 * Executor-Judge Phase 2: automatic review trigger.
 *
 * Hooks the generation completion lifecycle: after a user-turn generation
 * finishes, a completed assistant reply is reviewed automatically when the
 * session has Judge enabled in Supervised or Autonomous mode. Manual mode is
 * never auto-triggered; it stays explicitly user-driven.
 *
 * Safety guards (decideAutoReview, pure and unit-tested):
 * - one review per message id (no duplicate reviews of the same reply);
 * - one in-flight review per session (no overlap with a running run);
 * - skip while another generation is running or messages are queued (no
 *   interference with follow-up turns);
 * - chat sessions only; the reply must be settled, non-empty and not a fork
 *   marker;
 * - the Judge runtime itself never routes through the session generation
 *   service (its Executor/Judge calls are direct chatStream calls), so a
 *   review can never re-trigger another review recursively.
 */

import type { Message, SessionHeader, SessionSettings } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { rendererApplication } from '@/app/renderer-application'
import { readQueuedWork } from '../queue-projection'
import { getSessionSettings } from '@/stores/session/session-settings'
import { isSessionGenerating } from '@/stores/sessionActivityStore'
import { getJudgeSessionController, type ExecutorJudgeMode } from './judge-session'
import { upsertExecutorJudgePart } from './judge-parts'

export type AutoReviewSkipReason =
  | 'disabled'
  | 'manual-mode'
  | 'not-chat'
  | 'no-reply'
  | 'trivial-reply'
  | 'duplicate'
  | 'busy'
  | 'queued'

export interface AutoReviewDecision {
  triggered: boolean
  reason?: AutoReviewSkipReason
}

export interface AutoReviewInput {
  sessionType: SessionHeader['type']
  /** The candidate reply, already selected; null when no reply qualifies. */
  reply: Message | null
  /** Original user message, used only to identify social exchanges without evidence or attachments. */
  prompt?: Message
  judge: SessionSettings['executorJudge'] | undefined
  controllerRunning: boolean
  generating: boolean
  queued: boolean
  alreadyReviewed: boolean
}

const SOCIAL_PROMPT = /^(?:hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you|thanks a lot|thank you so much|ok|okay|cool|great|bye|goodbye)$/
const SOCIAL_REPLY = /^(?:hi|hello|hey|good morning|good afternoon|good evening|you're welcome|you are welcome|no problem|anytime|happy to help|my pleasure|ok|okay|glad to help|bye|goodbye|(?:hi |hello |hey )?how can i help(?: you)?(?: today)?)$/

function socialText(message: Message, includeReasoning = false): string | undefined {
  if (message.files?.length || message.links?.length ||
      message.contentParts.some((part) => part.type !== 'text' && !(includeReasoning && part.type === 'reasoning'))) {
    return
  }
  return getMessageText(message, false, false).normalize('NFKC').toLowerCase()
    .replace(/’/g, "'").replace(/[.,!?]+/g, ' ').trim().replace(/\s+/g, ' ')
}

function isTrivialExchange(prompt: Message | undefined, reply: Message): boolean {
  // A short factual answer, completion claim, or tool-backed reply can still merit review.
  return !!prompt && SOCIAL_PROMPT.test(socialText(prompt) ?? '') && SOCIAL_REPLY.test(socialText(reply, true) ?? '')
}

/** Pure eligibility check; order encodes the priority of skip reasons. */
export function decideAutoReview(input: AutoReviewInput): AutoReviewDecision {
  if (input.sessionType && input.sessionType !== 'chat') return { triggered: false, reason: 'not-chat' }
  if (!input.judge?.enabled) return { triggered: false, reason: 'disabled' }
  const mode: ExecutorJudgeMode = input.judge.mode ?? 'supervised'
  if (mode === 'manual') return { triggered: false, reason: 'manual-mode' }
  if (!input.reply) return { triggered: false, reason: 'no-reply' }
  if (input.alreadyReviewed) return { triggered: false, reason: 'duplicate' }
  if (input.controllerRunning) return { triggered: false, reason: 'busy' }
  if (input.generating || input.queued) return { triggered: false, reason: 'queued' }
  if (isTrivialExchange(input.prompt, input.reply)) return { triggered: false, reason: 'trivial-reply' }
  return { triggered: true }
}

/**
 * Select the reply to review from an ascending message window: the latest
 * settled assistant reply with text, plus the task text of the nearest
 * preceding user message.
 */
export function selectReviewTarget(rows: Message[]): { reply: Message; taskText: string; prompt?: Message } | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const message = rows[i]
    if (message.role !== 'assistant') continue
    if (message.generating === true || message.error || message.isForkMarker) continue
    const text = getMessageText(message, true, false)
    if (!text.trim()) continue
    let prompt: Message | undefined
    let taskText = ''
    for (let j = i - 1; j >= 0; j -= 1) {
      if (rows[j].role === 'user') {
        prompt = rows[j]
        taskText = getMessageText(prompt, true, false)
        break
      }
    }
    return { reply: message, taskText: taskText.trim() || 'Review the assistant reply.', prompt }
  }
  return null
}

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