import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  stopMessageGeneration: vi.fn(),
  readSessionMessages: vi.fn(),
  modifyMessage: vi.fn(),
}))
vi.mock('@/platform', () => ({ default: { type: 'desktop', reportRunSummary: vi.fn(), notifyRunStopped: vi.fn() } }))
vi.mock('@/stores/session/generation-cancellation', () => ({ stopMessageGeneration: mocks.stopMessageGeneration }))
vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions: { readSessionMessages: mocks.readSessionMessages } } }))
vi.mock('@/stores/session/messages', () => ({ modifyMessage: mocks.modifyMessage }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('VITE_RUN_HISTORY', '1')
  vi.resetModules()
})

it('marks running runs Interrupted, stops them and settles what was cut off, leaving other runs alone', async () => {
  const { getRunLedger, initializeRunLedger, stopRunsForQuit } = await import('./run-history')
  await initializeRunLedger()
  const store = getRunLedger()
  const start = async (userMessageId: string) => {
    const run = await store.start({ sessionId: 's', userMessageId })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, `reply-${userMessageId}`)
    return run
  }
  const active = await start('active')
  const waiting = await start('waiting')
  const done = await start('done')
  await store.setStatus(waiting.id, 'waiting', undefined, true)
  await store.setStatus(done.id, 'completed')
  await store.reserveTool(active.id, { tool: 'write_file', toolCallId: 'w', actionClass: 'unverifiable', outcome: 'allowed' })
  await store.reserveInference(active.id, 'streaming', { tokens: 5, costMicros: 0 })

  await expect(stopRunsForQuit()).resolves.toBe(1)

  expect(mocks.stopMessageGeneration).toHaveBeenCalledExactlyOnceWith('s', 'reply-active')
  const stopped = (await store.get(active.id))!
  expect(stopped.status).toBe('interrupted')
  expect(stopped.toolExecutions).toEqual([{ toolCallId: 'w', outcome: 'Outcome unknown' }])
  expect(stopped.inference?.[0]).toMatchObject({ id: 'streaming', source: 'interrupted', charged: { tokens: 5 } })
  expect((await store.get(waiting.id))?.status).toBe('waiting')
  expect((await store.get(done.id))?.status).toBe('completed')
})

it('clears the stale generating flag on an interrupted run reply during startup recovery', async () => {
  const { getRunLedger, initializeRunLedger } = await import('./run-history')
  const store = getRunLedger()
  const run = await store.start({ sessionId: 's', userMessageId: 'u' })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, 'reply-crash')
  mocks.readSessionMessages.mockResolvedValue({ messages: [{ id: 'reply-crash', role: 'assistant', generating: true, contentParts: [] }] })
  await initializeRunLedger()
  expect((await store.get(run.id))?.status).toBe('interrupted')
  expect(mocks.modifyMessage).toHaveBeenCalledOnce()
  expect(mocks.modifyMessage.mock.calls[0]).toEqual(['s', expect.objectContaining({ id: 'reply-crash', generating: false }), true])
})

it('settles the run even when stopping its generation fails', async () => {
  mocks.stopMessageGeneration.mockRejectedValue(new Error('stop failed'))
  const { getRunLedger, initializeRunLedger, stopRunsForQuit } = await import('./run-history')
  await initializeRunLedger()
  const store = getRunLedger()
  const run = await store.start({ sessionId: 's', userMessageId: 'x' })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, 'reply-x')
  await store.reserveTool(run.id, { tool: 'write_file', toolCallId: 'w', actionClass: 'unverifiable', outcome: 'allowed' })
  await expect(stopRunsForQuit()).resolves.toBe(1)
  const stopped = (await store.get(run.id))!
  expect(stopped.status).toBe('interrupted')
  expect(stopped.toolExecutions?.[0].outcome).toBe('Outcome unknown')
})
