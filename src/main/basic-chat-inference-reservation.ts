import type { KeyValueStoragePort } from '@chatbox/core/ports'
import type { BasicChatInferenceReservation } from '@shared/basic-chat-runs'

interface StoredReservation {
  requestId: string
  tokens: number
  costMicros?: number
  meter: string
  reservedAt: number
  reconciledAt?: number
}

const reservationsKey = (sessionId: string) => `basic-chat:inference-reservations:${sessionId}`

/**
 * Minimal main-side run-ledger reservation: one durable charge record per
 * inference (today the compaction summary). Full budget limits, events and
 * run attribution arrive with the main-host ledger; this keeps the same
 * reservation shape so the cutover only swaps the backing store. An empty
 * usage reconciles at the reserved estimate.
 */
export function createBasicChatInferenceReservation(
  store: Pick<KeyValueStoragePort, 'get' | 'set'>
): BasicChatInferenceReservation {
  async function load(sessionId: string): Promise<StoredReservation[]> {
    return ((await store.get<StoredReservation[]>(reservationsKey(sessionId))) ?? []) as StoredReservation[]
  }
  return {
    async reserveInference(sessionId, requestId, estimate, meter) {
      const reservations = await load(sessionId)
      reservations.push({
        requestId,
        tokens: estimate.tokens,
        ...(estimate.costMicros !== undefined ? { costMicros: estimate.costMicros } : {}),
        meter,
        reservedAt: Date.now(),
      })
      await store.set(reservationsKey(sessionId), reservations)
      return { allowed: true }
    },
    async reconcileInference(sessionId, requestId, usage) {
      const reservations = await load(sessionId)
      const reservation = reservations.find((entry) => entry.requestId === requestId)
      if (!reservation) return
      if (usage.tokens !== undefined) reservation.tokens = usage.tokens
      if (usage.costMicros !== undefined) reservation.costMicros = usage.costMicros
      reservation.reconciledAt = Date.now()
      await store.set(reservationsKey(sessionId), reservations)
    },
  }
}