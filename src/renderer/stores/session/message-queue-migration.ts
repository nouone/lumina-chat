import type { BasicChatQueueMigrationDroppedItem } from '@shared/basic-chat-runs'
import { getLogger } from '@/lib/utils'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'
import {
  abandonQueueForMainHostMigration,
  claimQueueForMainHostMigration,
  completeQueueForMainHostMigration,
  messageQueueStore,
} from './message-queue'

const log = getLogger('message-queue-migration')

export interface QueueMigrationReport {
  sessionId: string
  migrated: string[]
  dropped: BasicChatQueueMigrationDroppedItem[]
  failed?: string
}

/**
 * One-time cutover of renderer-persisted queue entries (localStorage key
 * `chatbox-message-queue-state`) into the main-host durable queue. Per session,
 * on first activation under LUMINA_MAIN_BASIC_CHAT:
 *
 *  1. claimQueueForMainHostMigration synchronously disables the renderer drain
 *     for that session, before any async handoff starts;
 *  2. the pending items are sent to the host's migrateQueue command, which
 *     writes them in one durable batch before scheduling any drain;
 *  3. only after that write succeeds is that session's entry removed from the
 *     renderer's persisted state, leaving all other sessions untouched.
 *
 * A failed session keeps its localStorage copy (so a later activation can
 * retry it), hands the drain claim back so the renderer resumes delivering it
 * immediately in the meantime, and does not block migration of the remaining
 * sessions.
 */
export async function migratePersistedQueueToMainHost(): Promise<QueueMigrationReport[]> {
  const client = mainBasicChatClient()
  if (!client) return []
  const state = messageQueueStore.getState()
  const sessionIds = Object.keys(state.queues).filter((sessionId) => (state.queues[sessionId]?.length ?? 0) > 0)
  const reports: QueueMigrationReport[] = []
  for (const sessionId of sessionIds) {
    const items = claimQueueForMainHostMigration(sessionId)
    if (items.length === 0) continue
    try {
      const result = await client.migrateQueue({ sessionId, items })
      completeQueueForMainHostMigration(sessionId)
      for (const dropped of result.dropped) {
        log.warn(`Queue migration dropped item ${dropped.id} for session ${sessionId}: ${dropped.reason}`)
      }
      reports.push({ sessionId, migrated: result.migrated, dropped: result.dropped })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`Queue migration failed for session ${sessionId}; kept localStorage copy for retry`, error)
      // The claim already disabled the renderer's own drain for this session;
      // since the host never durably received these items, hand it back so the
      // renderer keeps delivering them (as it did before this pass) instead of
      // leaving the session stuck until the next app launch retries migration.
      abandonQueueForMainHostMigration(sessionId)
      reports.push({ sessionId, migrated: [], dropped: [], failed: message })
    }
  }
  return reports
}
