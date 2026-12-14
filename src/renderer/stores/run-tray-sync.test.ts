import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { createRunLedger } from '@/storage/RunLedger'
import { findNewRunStops, startRunTraySync, summarizeRuns } from './run-tray-sync'

const platform = vi.hoisted(() => ({ reportRunSummary: vi.fn(), notifyRunStopped: vi.fn() }))
vi.mock('@/platform', () => ({ default: platform }))

beforeEach(() => vi.resetAllMocks())

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

async function startRun(store: ReturnType<typeof createRunLedger>, id: string, limits?: { tokens: number }) {
  const run = await store.start({ sessionId: 's', userMessageId: id, limits })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, `reply-${id}`)
  return run
}

it('counts running and waiting runs from run status', async () => {
  const store = createRunLedger(new IDBFactory())
  const a = await startRun(store, 'a')
  const b = await startRun(store, 'b')
  await startRun(store, 'c')
  await store.setStatus(a.id, 'waiting', undefined, true)
  await store.setStatus(b.id, 'completed')
  expect(summarizeRuns(await store.list())).toEqual({ running: 1, waiting: 1 })
})

it('reports a stop once, and not for runs that were already stopped', async () => {
  const store = createRunLedger(new IDBFactory())
  const stopped = await startRun(store, 'old')
  await store.interruptIfRunning(stopped.id)
  const fresh = await startRun(store, 'fresh')
  const before = await store.list()
  expect(findNewRunStops(findNewRunStops(new Map(), before).next, before).stops).toEqual([])
  await store.interruptIfRunning(fresh.id)
  const { stops, next } = findNewRunStops(findNewRunStops(new Map(), before).next, await store.list())
  expect(stops.map(({ run, kind }) => [run.id, kind])).toEqual([[fresh.id, 'interrupted']])
  expect(findNewRunStops(next, await store.list()).stops).toEqual([])
})

it('pushes counts to the tray and notifies when runs stop as Interrupted, Outcome unknown or Budget stopped', async () => {
  const store = createRunLedger(new IDBFactory())
  const interrupted = await startRun(store, 'i')
  const unknown = await startRun(store, 'u')
  const budget = await startRun(store, 'b', { tokens: 1 })
  const done = await startRun(store, 'd')
  startRunTraySync(store, await store.list())
  await settle()
  expect(platform.reportRunSummary).toHaveBeenLastCalledWith({ running: 4, waiting: 0 })
  expect(platform.notifyRunStopped).not.toHaveBeenCalled()

  await store.interruptIfRunning(interrupted.id)
  await store.reserveTool(unknown.id, { tool: 'write_file', toolCallId: 'w', actionClass: 'unverifiable', outcome: 'allowed' })
  await store.recoverToolOutcomes(unknown.id)
  await store.interruptIfRunning(unknown.id)
  await store.setStatus(done.id, 'completed')
  await expect(store.reserveInference(budget.id, 'x', { tokens: 5, costMicros: 0 })).resolves.toEqual({ allowed: false, reason: 'tokens' })
  await settle()
  expect(platform.notifyRunStopped.mock.calls.map(([notice]) => [notice.runId, notice.kind]).sort())
    .toEqual([[interrupted.id, 'interrupted'], [unknown.id, 'outcome-unknown'], [budget.id, 'budget-stopped']].sort())
  expect(platform.reportRunSummary).toHaveBeenLastCalledWith({ running: 0, waiting: 0 })
})
