import { mainBasicChatClient } from './basic-chat-run-client'
import {
  getQueuePausedReason,
  hasQueuedWork,
  type QueuePausedReason,
} from '@/stores/session/message-queue'

export interface ProjectedQueuePresence {
  queued: boolean
  pausedReason?: QueuePausedReason
}

/**
 * Queue presence/pause reason from the main host when its client is present,
 * otherwise from the renderer's own localStorage-backed queue. Same dual-path
 * shape as readCompactionRunning (compactionAtoms.ts).
 */
export async function readQueuePresence(sessionId: string): Promise<ProjectedQueuePresence> {
  const client = mainBasicChatClient()
  if (client) {
    const state = await client.readQueue(sessionId)
    return {
      queued: state.entries.length > 0,
      ...(state.pausedReason ? { pausedReason: state.pausedReason } : {}),
    }
  }
  const pausedReason = getQueuePausedReason(sessionId)
  return { queued: hasQueuedWork(sessionId), ...(pausedReason ? { pausedReason } : {}) }
}

export async function readQueuedWork(sessionId: string): Promise<boolean> {
  return (await readQueuePresence(sessionId)).queued
}

export async function readQueuePausedReason(sessionId: string): Promise<QueuePausedReason | undefined> {
  return (await readQueuePresence(sessionId)).pausedReason
}
