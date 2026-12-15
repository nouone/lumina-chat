import type { BasicChatCompactionRun } from '@shared/basic-chat-runs'
import { getDefaultStore } from 'jotai'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { createBasicChatRunClient } from '@/packages/basic-chat-run-client'
import {
  type CompactionUIState,
  compactionUIStateMapAtom,
  getCompactionUIState,
  setCompactionUIState,
} from '@/stores/atoms/compactionAtoms'

const idle: CompactionUIState = { status: 'idle', streamingText: '', summaryMessageId: null, error: null } as const
const subscribeLegacy = (notify: () => void) => getDefaultStore().sub(compactionUIStateMapAtom, notify)
const disconnected = () => () => {}

export function useCompactionProjection(sessionId: string) {
  const desktop = typeof window === 'undefined' ? undefined : window.electronAPI
  const host = desktop?.mainInferenceScheduling ? desktop : undefined
  // Keep the flag-off renderer path isolated from host snapshots and events.
  const legacy = useSyncExternalStore(host ? disconnected : subscribeLegacy, () =>
    host ? undefined : getCompactionUIState(sessionId)
  )
  const [snapshot, setSnapshot] = useState<{ sessionId: string; run?: BasicChatCompactionRun }>()
  const [dismissed, setDismissed] = useState<string>()
  useEffect(() => {
    if (!host || !sessionId) return
    let active = true
    let mirrored = false
    const unsubscribe = host.onBasicChatCompactionMirror?.((event) => {
      if (!active || event.sessionId !== sessionId) return
      mirrored = true
      setSnapshot({ sessionId, run: event.compaction })
    })
    // Subscribe first. A late snapshot must never overwrite a newer push.
    const client = createBasicChatRunClient((channel, payload) => host.invoke(channel, payload))
    void client
      .read(sessionId)
      .then((session) => {
        if (active && !mirrored) setSnapshot({ sessionId, run: session?.compaction })
      })
      .catch(() => {
        // A removed session has no projection. The listener remains live.
      })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [host, sessionId])

  const run = snapshot?.sessionId === sessionId ? snapshot.run : undefined
  const dismiss = useCallback(() => {
    if (host) setDismissed(run?.id)
    else setCompactionUIState(sessionId, idle)
  }, [host, run?.id, sessionId])
  const state = legacy ?? (run && run.id !== dismissed ? run : idle)
  return { state, dismiss, updatedAt: run?.updatedAt }
}
