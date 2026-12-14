import { useEffect, useSyncExternalStore } from 'react'
import type { ToolAdmissionDecision } from '@shared/tool-admission'
import { initializeRunLedger, runHistoryEnabled } from '@/stores/run-history'

const decisions = new Map<string, ToolAdmissionDecision>()
const listeners = new Set<() => void>()
let watching = false

function watch() {
  if (watching) return
  watching = true
  void initializeRunLedger().then((ledger) => {
    let revision = 0
    const refresh = () => {
      const current = ++revision
      void ledger.list().then((runs) => {
        if (current !== revision) return
        const next = new Map<string, ToolAdmissionDecision>()
        for (const run of runs.slice().reverse()) {
          for (const { admission } of run.events) {
            if (admission) next.set(JSON.stringify([run.sessionId, admission.toolCallId]), admission)
          }
        }
        for (const key of decisions.keys()) if (!next.has(key)) decisions.delete(key)
        for (const [key, value] of next) {
          const previous = decisions.get(key)
          if (!previous || previous.outcome !== value.outcome || previous.reason !== value.reason) decisions.set(key, value)
        }
        listeners.forEach((listener) => listener())
      }).catch(() => undefined)
    }
    ledger.subscribe(refresh)
    refresh()
  }).catch(() => { watching = false })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useToolAdmissionStatus(sessionId: string | undefined, toolCallId: string) {
  useEffect(() => { if (runHistoryEnabled && sessionId) watch() }, [sessionId])
  return useSyncExternalStore(subscribe, () => decisions.get(JSON.stringify([sessionId, toolCallId])))
}
