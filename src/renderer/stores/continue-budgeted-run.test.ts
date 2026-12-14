import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import { createToolAdmission } from '@/packages/model-calls/tool-admission'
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

it.each([
  ['read_file', 'completed', true],
  ['write_file', 'Outcome unknown', false],
] as const)('a failed %s part (state error) with ledger outcome "%s" continues: %s', async (toolName, outcome, continues) => {
  const store = createRunLedger(new IDBFactory())
  mocks.ledger.mockResolvedValue(store)
  const run = await store.start({ sessionId: 's', userMessageId: 'u', limits: { tokens: 10 } })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, 'a')
  const execute = vi.fn().mockRejectedValue(new Error('tool failed'))
  const inputSchema = validatedToolSchema({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false })
  const tool = createToolAdmission({ sessionId: 's', replyId: 'a' }).wrap(toolName, { inputSchema, execute })
  await expect(tool.execute?.({ path: 'file.txt' }, { toolCallId: 'failed', messages: [], context: undefined })).rejects.toThrow('tool failed')
  expect((await store.get(run.id))?.toolExecutions?.[0].outcome).toBe(outcome)
  await store.reserveInference(run.id, 'made', { tokens: 5, costMicros: 0 })
  await store.reconcileInference(run.id, 'made', { tokens: 5 })
  await store.reserveInference(run.id, 'would-exceed', { tokens: 6, costMicros: 0 })
  const stopped = (await store.get(run.id))!
  const extension = continuationProposal(stopped.limits, stopped.budgetStop)!
  const failed = { type: 'tool-call', state: 'error', toolCallId: 'failed', toolName, args: { path: 'file.txt' } }
  mocks.read.mockResolvedValue({ messages: [{ message: { id: 'a', role: 'assistant', generating: false, contentParts: [failed] } }] })
  await expect(continueBudgetedRun(stopped, extension)).resolves.toBe(continues)
  expect(mocks.orchestrate).toHaveBeenCalledTimes(continues ? 1 : 0)
})

it('refuses a continuation with a tool whose effects are unsettled', async () => {
  const { store, stopped, extension } = await setup()
  mocks.read.mockResolvedValue({ messages: [{ message: { id: 'a', role: 'assistant', contentParts: [{ type: 'tool-call', state: 'call' }] } }] })
  await expect(continueBudgetedRun(stopped, extension)).resolves.toBe(false)
  expect(mocks.orchestrate).not.toHaveBeenCalled()
  expect((await store.get(stopped.id))?.status).toBe('budget-exhausted')
})
