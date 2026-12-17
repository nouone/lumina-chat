import type { BasicChatReplyStreamEvent } from '@shared/basic-chat-runs'
import type { Message } from '@shared/types'
import { useCallback, useSyncExternalStore } from 'react'

// In-progress main-host replies, pushed over IPC while a model step streams.
// Display only: the stored row stays the source of truth.
type Live = Extract<BasicChatReplyStreamEvent, { done?: false }>

/** Keeps the last frame up briefly so the step's final save can reach the cache first. */
const DROP_DELAY_MS = 300

const live = new Map<string, Live>()
const drops = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Map<string, Set<() => void>>()
let started = false

const keyOf = (sessionId: string, messageId: string) => JSON.stringify([sessionId, messageId])
const notify = (key: string) => listeners.get(key)?.forEach((listener) => listener())

function start() {
  if (started || typeof window === 'undefined') return
  const desktop = window.electronAPI
  if (!desktop?.onBasicChatReplyStream) return
  started = true
  desktop.onBasicChatReplyStream((event) => {
    const key = keyOf(event.sessionId, event.messageId)
    clearTimeout(drops.get(key))
    drops.delete(key)
    if (event.done) {
      drops.set(
        key,
        setTimeout(() => {
          drops.delete(key)
          live.delete(key)
          notify(key)
        }, DROP_DELAY_MS)
      )
      return
    }
    live.set(key, event)
    notify(key)
  })
}

export function useLiveReplyMessage(sessionId: string, message: Message): Message {
  start()
  const key = keyOf(sessionId, message.id)
  const subscribe = useCallback(
    (listener: () => void) => {
      const set = listeners.get(key) ?? new Set()
      set.add(listener)
      listeners.set(key, set)
      return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(key)
      }
    },
    [key]
  )
  const frame = useSyncExternalStore(subscribe, () => live.get(key))
  if (!frame || !message.generating || message.contentParts.length < frame.from) return message
  return {
    ...message,
    contentParts: [...message.contentParts.slice(0, frame.from), ...frame.parts],
    status: frame.status ?? message.status,
  }
}
