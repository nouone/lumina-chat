import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { continuationProposal } from '@/storage/RunBudget'
import { createRunLedger } from '@/storage/RunLedger'
import { continueBudgetedRun } from './continue-budgeted-run'

const mocks = vi.hoisted(() => ({ ledger: vi.fn(), read: vi.fn(), update: vi.fn(), orchestrate: vi.fn() }))
vi.mock('./run-history', () => ({ initializeRunLedger: mocks.ledger, runHistoryEnabled: true }))
vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions: { readSessionTranscriptWindow: mocks.read, updateMessage: mocks.update } } }))
vi.mock('@/adapters/CurrentGenerationService', () => ({ currentGenerationService: { orchestrate: mocks.orchestrate } }))

beforeEach(() => vi.resetAllMocks())

async function setup() {
  const store = createRunLedger(new IDBFactory())
  mocks.ledger.mockResolvedValue(store)
  const run = await store.start({ sessionId: 's', userMessageId: 'u', limits: { tokens: 10 } })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, 'a')
  await store.reserveInference(run.id, 'made', { tokens: 5, costMicros: 0 })
  await store.reconcileInference(run.id, 'made', { tokens: 5 })
  await store.reserveInference(run.id, 'would-exceed', { tokens: 6, costMicros: 0 })
  const stopped = (await store.get(run.id))!
  const extension = continuationProposal(stopped.limits, stopped.budgetStop)!
  return { store, stopped, extension }
}

it('uses the same reply with committed tool results when continuing', async () => {
  const { store, stopped, extension } = await setup()
  const result = { type: 'tool-call', state: 'result', toolCallId: 'read', toolName: 'read_file', result: { content: 'existing' } }
  mocks.read.mockResolvedValue({ messages: [{ message: { id: 'a', role: 'assistant', generating: false, error: 'budget exhausted', finishReason: 'error', contentParts: [result] } }] })
  await expect(continueBudgetedRun(stopped, extension)).resolves.toBe(true)
  expect(mocks.update).toHaveBeenCalledWith('s', 'a', expect.objectContaining({
    error: undefined, finishReason: undefined, contentParts: [result],
  }))
  expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.orchestrate.mock.invocationCallOrder[0])
  expect(mocks.orchestrate).toHaveBeenCalledWith('s', expect.objectContaining({ id: 'a', contentParts: [result] }),
    expect.objectContaining({ appendToMessage: true }))
  expect((await store.get(stopped.id))?.inference?.[0].charged?.tokens).toBe(5)
  expect(await store.listAttempts(stopped.id)).toHaveLength(2)
  await expect(continueBudgetedRun(stopped, extension)).resolves.toBe(false)
  expect(mocks.orchestrate).toHaveBeenCalledOnce()
})

it('refuses a continuation with a tool whose effects are unsettled', async () => {
  const { store, stopped, extension } = await setup()
  mocks.read.mockResolvedValue({ messages: [{ message: { id: 'a', role: 'assistant', contentParts: [{ type: 'tool-call', state: 'error' }] } }] })
  await expect(continueBudgetedRun(stopped, extension)).resolves.toBe(false)
  expect(mocks.orchestrate).not.toHaveBeenCalled()
  expect((await store.get(stopped.id))?.status).toBe('budget-exhausted')
})
