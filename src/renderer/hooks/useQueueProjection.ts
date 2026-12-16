import type { BasicChatQueueEntry, BasicChatQueueState } from '@shared/basic-chat-runs'
import { createMessage } from '@shared/types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'
import {
  clearPendingQueuedMessages,
  messageQueueStore,
  type QueuePausedReason,
  type QueuedItem,
  removeQueuedMessage,
  requestSteerQueuedMessage,
  resumeQueueAndDrain,
  updateQueuedMessageText,
  wakeQueuedUserMessages,
} from '@/stores/session/message-queue'

export interface QueueProjectionActions {
  wake: () => void
  remove: (itemId: string) => void
  update: (itemId: string, text: string) => void
  steer: (itemId: string) => void
  resume: () => void
  clear: () => void
}

export interface QueueProjection {
  host: boolean
  items: QueuedItem[] | undefined
  pausedReason: QueuePausedReason | undefined
  actions: QueueProjectionActions
}

function toQueuedItem(entry: BasicChatQueueEntry): QueuedItem {
  if (entry.kind === 'compaction') {
    return {
      kind: 'compaction',
      id: entry.id,
      createdAt: entry.createdAt,
      ...(entry.prompt !== undefined ? { prompt: entry.prompt } : {}),
      ...(entry.force ? { force: true } : {}),
      ...(entry.conversationAnchorId ? { conversationAnchorId: entry.conversationAnchorId } : {}),
      ...((entry as { inFlight?: boolean }).inFlight ? { inFlight: true } : {}),
    }
  }
  return {
    kind: 'message',
    id: entry.id,
    createdAt: entry.createdAt,
    message: { ...createMessage('user', entry.text), id: entry.id },
    ...(entry.conversationAnchorId ? { conversationAnchorId: entry.conversationAnchorId } : {}),
    ...(entry.inFlight ? { inFlight: true } : {}),
    ...(entry.steerRequested ? { steerRequested: true } : {}),
  }
}

/**
 * The queue list for one session: main-host durable queue when its client is
 * present, otherwise the renderer's local queue unchanged. The main host has
 * no queue push channel yet, so the projected path polls the small snapshot and
 * re-reads eagerly after its own mutations.
 */
export function useQueueProjection(sessionId: string): QueueProjection {
  const desktop = typeof window === 'undefined' ? undefined : window.electronAPI
  const host = Boolean(desktop?.mainInferenceScheduling)

  const legacyItems = useStore(messageQueueStore, (state) =>
    host ? undefined : state.queues[sessionId]
  )
  const legacyPaused = useStore(messageQueueStore, (state) =>
    host ? undefined : state.paused[sessionId]
  )

  const [snapshot, setSnapshot] = useState<{ sessionId: string; state: BasicChatQueueState }>()

  useEffect(() => {
    if (!host || !sessionId) return
    const client = mainBasicChatClient()
    if (!client) return
    let active = true
    const load = () => {
      void client
        .readQueue(sessionId)
        .then((state) => {
          if (active) setSnapshot({ sessionId, state })
        })
        .catch(() => {})
    }
    setSnapshot(undefined)
    load()
    const timer = setInterval(load, 1000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [host, sessionId])

  const refresh = useCallback(async () => {
    const client = mainBasicChatClient()
    if (!client) return
    try {
      setSnapshot({ sessionId, state: await client.readQueue(sessionId) })
    } catch {
      // A transient read failure leaves the last snapshot in place.
    }
  }, [sessionId])

  const actions = useMemo<QueueProjectionActions>(() => {
    const client = mainBasicChatClient()
    if (host && client) {
      const thenRefresh = (operation: Promise<unknown>) => {
        void operation.then(refresh).catch(() => {})
      }
      return {
        // Main-host drains are scheduled by enqueue/recovery; there is no
        // renderer-owned timer to nudge.
        wake: () => {},
        remove: (itemId) => thenRefresh(client.removeQueued({ sessionId, entryId: itemId })),
        update: (itemId, text) => thenRefresh(client.updateQueued({ sessionId, entryId: itemId, text })),
        steer: (itemId) => {
          void client
            .requestSteer({ sessionId, entryId: itemId })
            .then(refresh)
            .catch(() => {})
        },
        resume: () => thenRefresh(client.resumeQueue(sessionId)),
        clear: () => thenRefresh(client.clearQueued(sessionId)),
      }
    }
    return {
      wake: () => wakeQueuedUserMessages(sessionId),
      remove: (itemId) => removeQueuedMessage(sessionId, itemId),
      update: (itemId, text) => updateQueuedMessageText(sessionId, itemId, text),
      steer: (itemId) => {
        requestSteerQueuedMessage(sessionId, itemId)
      },
      resume: () => resumeQueueAndDrain(sessionId),
      clear: () => clearPendingQueuedMessages(sessionId),
    }
  }, [host, sessionId, refresh])

  const projected = snapshot?.sessionId === sessionId ? snapshot.state : undefined
  return {
    host,
    items: host ? projected?.entries.map(toQueuedItem) : legacyItems,
    pausedReason: host ? projected?.pausedReason : legacyPaused,
    actions,
  }
}
