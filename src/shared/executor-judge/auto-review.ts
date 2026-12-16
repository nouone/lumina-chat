/**
 * Host-safe automatic review admission rules.
 *
 * Pure eligibility and reply-target selection shared by the renderer trigger
 * and the main-host run service. No store or model access here.
 */
import type { Message, SessionHeader, SessionSettings } from '@shared/types'
import { getMessageText } from '@shared/utils/message'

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

export type AutoReviewMode = 'manual' | 'supervised' | 'autonomous'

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
  return !!prompt && SOCIAL_PROMPT.test(socialText(prompt) ?? '') && SOCIAL_REPLY.test(socialText(reply, true) ?? '')
}

/** Pure eligibility check; order encodes the priority of skip reasons. */
export function decideAutoReview(input: AutoReviewInput): AutoReviewDecision {
  if (input.sessionType && input.sessionType !== 'chat') return { triggered: false, reason: 'not-chat' }
  if (!input.judge?.enabled) return { triggered: false, reason: 'disabled' }
  const mode: AutoReviewMode = input.judge.mode ?? 'supervised'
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
