import type { RunStopKind, RunSummary } from '@shared/run-recovery'
import platform from '@/platform'
import { getRunStopKind, type Run, type createRunLedger } from '@/storage/RunLedger'

export function summarizeRuns(runs: Run[]): RunSummary {
  return {
    running: runs.filter(({ status }) => status === 'running').length,
    waiting: runs.filter(({ status }) => status === 'waiting').length,
  }
}

/** Stops that appeared since `known`; `next` is the kind map to compare against next time. */
export function findNewRunStops(known: ReadonlyMap<string, RunStopKind | undefined>, runs: Run[]) {
  const next = new Map<string, RunStopKind | undefined>()
  const stops: { run: Run; kind: RunStopKind }[] = []
  for (const run of runs) {
    const kind = getRunStopKind(run)
    next.set(run.id, kind)
    if (kind && known.get(run.id) !== kind) stops.push({ run, kind })
  }
  return { stops, next }
}

/**
 * Reports run counts to the tray and one notification per run that newly stops as Interrupted,
 * Outcome unknown or Budget stopped. `initial` is the state before startup recovery, so runs that
 * recovery stops are announced and runs that were already stopped are not.
 */
export function startRunTraySync(store: ReturnType<typeof createRunLedger>, initial: Run[]) {
  let known = findNewRunStops(new Map(), initial).next
  let lastSummary = ''
  let syncing = false
  let again = false

  async function sync() {
    if (syncing) {
      again = true
      return
    }
    syncing = true
    try {
      const runs = await store.list()
      const summary = summarizeRuns(runs)
      const serialized = JSON.stringify(summary)
      if (serialized !== lastSummary) {
        lastSummary = serialized
        await platform.reportRunSummary?.(summary)
      }
      const { stops, next } = findNewRunStops(known, runs)
      known = next
      for (const { run, kind } of stops) await platform.notifyRunStopped?.({ runId: run.id, sessionId: run.sessionId, kind })
    } finally {
      syncing = false
      if (again) {
        again = false
        schedule()
      }
    }
  }

  function schedule() {
    void sync().catch((error) => console.error('Failed to sync run state to the tray', error))
  }

  const unsubscribe = store.subscribe(schedule)
  schedule()
  return unsubscribe
}
