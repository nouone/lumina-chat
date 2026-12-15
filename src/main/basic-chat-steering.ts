import type { GenerationSteeringConsumer, GenerationSteeringInjectResult } from '@chatbox/core/generation'
import type { BasicChatQueueEntry, BasicChatStorage } from '@shared/basic-chat-runs'
import { createMessage, type Message } from '@shared/types'
import type { ModelMessage } from 'ai'

// Only one generation per session may consume queued messages for steering.
// Main-host turns are already serialized by the session generation lock, but
// keeping the same first-wins guard as the renderer consumer makes the
// single-consumer invariant hold for any host that registers one.
const activeConsumers = new Map<string, symbol>()

export interface BasicChatSteeringDependencies {
  sessionId: string
  store: BasicChatStorage
  /** Frozen causal-path identities for this generation; null when unavailable. */
  conversationScope: () => Promise<ReadonlySet<string> | null>
  /** Durably insert the steered user message after the anchor; fail closed. */
  persistSteeredMessage: (message: Message, afterMessageId: string) => Promise<void>
  setSteerRequested: (entryId: string, requested: boolean) => Promise<void>
  clearSteerRequests: () => Promise<void>
  reportError?: (error: unknown) => void
}

function toModelMessage(text: string): ModelMessage {
  return { role: 'user', content: text }
}

/**
 * Main-host steering consumer.
 *
 * Implements the same host-neutral GenerationSteeringConsumer contract as the
 * renderer's step-loop consumer, but over the durable main-host queue and for
 * a single-shot stream: the caller invokes inject() at a safe chunk boundary
 * with the full prompt the next provider request should continue from (already
 * containing any earlier steered turns), then finalizes the interrupted
 * assistant segment and starts a continuation request.
 *
 * Only items explicitly flagged `steerRequested` are candidates; ordinary
 * queued sends wait for the turn to settle.
 */
export function registerBasicChatSteeringConsumer(
  deps: BasicChatSteeringDependencies
): GenerationSteeringConsumer | null {
  const { sessionId, store, conversationScope, persistSteeredMessage, setSteerRequested, clearSteerRequests } = deps
  if (activeConsumers.has(sessionId)) return null
  const token = Symbol('basic-chat-steering-consumer')
  activeConsumers.set(sessionId, token)

  const steeredUserIds = new Set<string>()
  const admittedAnchorIds = new Set<string>()
  let scope: ReadonlySet<string> | null | undefined
  let pendingScope: Promise<ReadonlySet<string> | null> | undefined

  const isActive = () => activeConsumers.get(sessionId) === token

  return {
    async inject(messages: ModelMessage[], anchorMessageId: string): Promise<GenerationSteeringInjectResult> {
      const effective = [...messages]
      const consumed: Message[] = []
      let anchorId = anchorMessageId

      while (isActive()) {
        const queued = await store.readQueuedRequests(sessionId)
        // The first explicitly requested, not-yet-in-flight message is the
        // only candidate. Ordinary queued work is never eligible.
        const candidate = queued.find(
          (entry): entry is Extract<BasicChatQueueEntry, { kind: 'message' }> =>
            entry.kind === 'message' && entry.steerRequested === true && !entry.inFlight
        )
        if (!candidate?.conversationAnchorId) break

        if (scope === undefined) {
          try {
            pendingScope ??= conversationScope()
            const loadedScope = await pendingScope
            if (!isActive()) break
            scope = loadedScope
          } catch (error) {
            pendingScope = undefined
            deps.reportError?.(error)
            break
          }
        }
        if (scope === null) {
          // The conversation topology could not be recovered safely; requested
          // messages stay in the ordinary queue and deliver later.
          await clearSteerRequests().catch((error: unknown) => deps.reportError?.(error))
          break
        }
        const resolvedScope = scope
        if (!resolvedScope.has(candidate.conversationAnchorId) && !admittedAnchorIds.has(candidate.conversationAnchorId)) {
          // A fork/thread switch moved the anchor off this generation's
          // conversation. Leave it for the ordinary delivery anchor check.
          break
        }

        // Claim durably before persisting: a crash mid-write still leaves the
        // item in the queue, marked in flight, instead of losing it.
        await store.markQueuedRequestInFlight(sessionId, candidate.id, true)
        const durable: Message = { ...createMessage('user', candidate.text), generating: false, steered: true }
        try {
          // Persist first: the model must never see a message the session lost.
          await persistSteeredMessage(durable, anchorId)
        } catch (error) {
          deps.reportError?.(error)
          // Drop the steer request too, so a persistent failure cannot loop.
          await store.markQueuedRequestInFlight(sessionId, candidate.id, false).catch(() => {})
          await setSteerRequested(candidate.id, false).catch(() => {})
          break
        }
        await store.removeQueuedRequest(sessionId, candidate.id)

        anchorId = durable.id
        steeredUserIds.add(durable.id)
        admittedAnchorIds.add(durable.id)
        effective.push(toModelMessage(candidate.text))
        consumed.push(durable)
      }

      return {
        messages: consumed.length > 0 ? effective : undefined,
        consumed,
      }
    },
    admitAnchor(messageId: string) {
      admittedAnchorIds.add(messageId)
    },
    getInjectedMessageIds() {
      return Array.from(steeredUserIds)
    },
    release() {
      if (!isActive()) return
      activeConsumers.delete(sessionId)
      // The generation these requests targeted is over; the items now simply
      // deliver in order, so the "interjecting" state must not linger.
      void clearSteerRequests().catch((error: unknown) => deps.reportError?.(error))
    },
  }
}

export function resetBasicChatSteeringForTests(): void {
  activeConsumers.clear()
}
