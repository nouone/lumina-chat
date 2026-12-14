import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { createRunLedger } from '@/storage/RunLedger'
import { canResumeInterruptedRun, resumeInterruptedRun } from './resume-interrupted-run'

const mocks = vi.hoisted(() => ({ ledger: vi.fn(), read: vi.fn(), update: vi.fn(), orchestrate: vi.fn() }))
vi.mock('./run-history', () => ({ initializeRunLedger: mocks.ledger, runHistoryEnabled: true }))
vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions: { readSessionTranscriptWindow: mocks.read, updateMessage: mocks.update } } }))
vi.mock('@/adapters/CurrentGenerationService', () => ({ currentGenerationService: { orchestrate: mocks.orchestrate } }))

beforeEach(() => vi.resetAllMocks())

const finished = { type: 'tool-call', state: 'result', toolCallId: 'read', toolName: 'read_file', result: { content: 'kept' } }
const reply = (parts: unknown[], generating = false) => ({ messages: [{ message: { id: 'a', role: 'assistant', generating, contentParts: parts } }] })

// A run Lumina closed on while a model request was streaming.
async function interruptedRun({ cutOffWrite = false } = {}) {
  const store = createRunLedger(new IDBFactory())
  mocks.ledger.mockResolvedValue(store)
  const run = await store.start({ sessionId: 's', userMessageId: 'u' })
  if (!run) throw new Error('Expected run')
  await store.linkReply(run.id, 'a')
  await store.reserveTool(run.id, { tool: 'read_file', toolCallId: 'read', actionClass: 'read', outcome: 'allowed' })
  await store.completeTool(run.id, 'read')
  await store.reserveInference(run.id, 'cut-off', { tokens: 5, costMicros: 0 })
  await store.reconcileInference(run.id, 'cut-off', {}, true)
  if (cutOffWrite) {
    await store.reserveTool(run.id, { tool: 'write_file', toolCallId: 'write', actionClass: 'unverifiable', outcome: 'allowed' })
    await store.recoverToolOutcomes(run.id) // what startup recovery does to a call that never settled
  }
  await store.interruptIfRunning(run.id)
  return { store, run: (await store.get(run.id))! }
}

it('resumes the same reply as a new attempt without running finished tools again', async () => {
  const { store, run } = await interruptedRun()
  mocks.read.mockResolvedValue(reply([finished]))
  await expect(canResumeInterruptedRun(run)).resolves.toBe(true)
  await expect(resumeInterruptedRun(run)).resolves.toBe(true)
  expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.orchestrate.mock.invocationCallOrder[0])
  expect(mocks.orchestrate).toHaveBeenCalledWith('s', expect.objectContaining({ id: 'a', contentParts: [finished], generating: true }),
    expect.objectContaining({ operationType: 'regenerate', appendToMessage: true }))
  expect(await store.listAttempts(run.id)).toHaveLength(2)
  // The finished read was kept as it was, not reserved or run a second time.
  expect((await store.get(run.id))?.toolExecutions).toEqual([{ toolCallId: 'read', outcome: 'completed' }])
})

it.each([
  ['a call is still pending', reply([{ type: 'tool-call', state: 'call' }])],
  ['the reply is still generating', reply([finished], true)],
])('does not resume when %s', async (_name, transcript) => {
  const { store, run } = await interruptedRun()
  mocks.read.mockResolvedValue(transcript)
  await expect(canResumeInterruptedRun(run)).resolves.toBe(false)
  await expect(resumeInterruptedRun(run)).resolves.toBe(false)
  expect(mocks.orchestrate).not.toHaveBeenCalled()
  expect((await store.get(run.id))?.status).toBe('interrupted')
})

it('does not resume while a call has an unknown outcome, and does after the user has checked it', async () => {
  const { store, run } = await interruptedRun({ cutOffWrite: true })
  mocks.read.mockResolvedValue(reply([finished, { type: 'tool-call', state: 'error', toolCallId: 'write' }]))
  await expect(canResumeInterruptedRun(run)).resolves.toBe(false)
  await expect(resumeInterruptedRun(run)).resolves.toBe(false)
  expect(mocks.orchestrate).not.toHaveBeenCalled()
  expect((await store.get(run.id))?.status).toBe('interrupted')

  await store.resolveUnknownOutcome(run.id, 'write')
  const reviewed = (await store.get(run.id))!
  await expect(canResumeInterruptedRun(reviewed)).resolves.toBe(true)
  await expect(resumeInterruptedRun(reviewed)).resolves.toBe(true)
  expect(mocks.orchestrate).toHaveBeenCalledOnce()
  // The write was reviewed, not retried: no second reservation was made for it.
  expect((await store.get(run.id))?.toolExecutions?.filter(({ toolCallId }) => toolCallId === 'write'))
    .toEqual([{ toolCallId: 'write', outcome: 'user-reviewed' }])
})
