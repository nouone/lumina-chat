// @vitest-environment jsdom
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Run } from '@/storage/RunLedger'
import { OutcomeUnknownPanel, InterruptedBanner, unknownReasonText } from './RunRecovery'

const mocks = vi.hoisted(() => ({
  readSessionMessages: vi.fn(),
  resolveUnknownOutcome: vi.fn(),
  canResumeInterruptedRun: vi.fn(),
  resumeInterruptedRun: vi.fn(),
}))
vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions: { readSessionMessages: mocks.readSessionMessages } } }))
vi.mock('@/stores/run-history', () => ({
  runHistoryEnabled: true,
  initializeRunLedger: async () => ({ resolveUnknownOutcome: mocks.resolveUnknownOutcome }),
}))
vi.mock('@/stores/resume-interrupted-run', () => ({
  canResumeInterruptedRun: mocks.canResumeInterruptedRun,
  resumeInterruptedRun: mocks.resumeInterruptedRun,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, values?: Record<string, string>) => text.replace(/{{(\w+)}}/g, (_, key) => String(values?.[key])),
  }),
}))

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  mocks.resolveUnknownOutcome.mockResolvedValue(true)
  mocks.resumeInterruptedRun.mockResolvedValue(true)
  mocks.readSessionMessages.mockResolvedValue({
    messages: [{
      id: 'reply', role: 'assistant',
      contentParts: [{ type: 'tool-call', state: 'error', toolCallId: 'call-1', toolName: 'run_command', args: { command: 'git push origin main' } }],
    }],
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const base: Run = {
  id: 'run1', sessionId: 'session1', userMessageId: 'u', replyId: 'reply', status: 'interrupted', startedAt: 0, finishedAt: 5,
  events: [
    { sequence: 1, at: 0, kind: 'running' },
    { sequence: 2, at: 1, kind: 'tool-admission', admission: { tool: 'edit_file', toolCallId: 'call-0', actionClass: 'reversible-write', outcome: 'allowed' } },
    { sequence: 3, at: 2, kind: 'tool-admission', admission: { tool: 'run_command', toolCallId: 'call-1', actionClass: 'unverifiable', outcome: 'allowed' } },
  ],
}
const unknownRun = (reason?: 'tool-error'): Run => ({ ...base, toolExecutions: [{ toolCallId: 'call-1', outcome: 'Outcome unknown', reason }] })
const ui = (node: React.ReactNode) => render(<MantineProvider>{node}</MantineProvider>)

it('shows the Interrupted banner only when resuming would be allowed', async () => {
  mocks.canResumeInterruptedRun.mockResolvedValue(false)
  const { rerender } = ui(<InterruptedBanner run={base} />)
  await waitFor(() => expect(mocks.canResumeInterruptedRun).toHaveBeenCalledWith(base))
  expect(screen.queryByText('Interrupted')).toBeNull()

  mocks.canResumeInterruptedRun.mockResolvedValue(true)
  const again = { ...base }
  rerender(<MantineProvider><InterruptedBanner run={again} /></MantineProvider>)
  expect(await screen.findByText('Interrupted')).toBeTruthy()
  expect(screen.getByText('run_command')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Leave as is' })).toBeTruthy()
})

it('does not ask about resuming a run that is not interrupted', () => {
  ui(<InterruptedBanner run={{ ...base, status: 'completed' }} />)
  expect(mocks.canResumeInterruptedRun).not.toHaveBeenCalled()
  expect(screen.queryByText('Interrupted')).toBeNull()
})

it('resumes from the banner, and Leave as is dismisses it', async () => {
  mocks.canResumeInterruptedRun.mockResolvedValue(true)
  ui(<InterruptedBanner run={base} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
  await waitFor(() => expect(mocks.resumeInterruptedRun).toHaveBeenCalledWith(base))
  fireEvent.click(screen.getByRole('button', { name: 'Leave as is' }))
  expect(screen.queryByText('Interrupted')).toBeNull()
})

it('says so when resuming does not go ahead', async () => {
  mocks.canResumeInterruptedRun.mockResolvedValue(true)
  mocks.resumeInterruptedRun.mockResolvedValue(false)
  ui(<InterruptedBanner run={base} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Could not resume the run.')
})

it('lists each unknown call with its tool, exact arguments and a plain reason', async () => {
  ui(<OutcomeUnknownPanel run={unknownRun('tool-error')} />)
  expect(screen.getByText('Outcome unknown: check before continuing')).toBeTruthy()
  expect(screen.getByText('run_command')).toBeTruthy()
  expect(screen.getByText('Tool error')).toBeTruthy()
  expect(screen.getByText('The tool reported an error and may have changed something before failing.')).toBeTruthy()
  expect((await screen.findByText(/git push origin main/)).textContent).toBe(JSON.stringify({ command: 'git push origin main' }, null, 2))
  expect(mocks.readSessionMessages).toHaveBeenCalledWith({ sessionId: 'session1', messageIds: ['reply'] })
})

it('falls back when the arguments are not in the reply', async () => {
  mocks.readSessionMessages.mockResolvedValue({ messages: [] })
  ui(<OutcomeUnknownPanel run={unknownRun()} />)
  expect(await screen.findByText('Arguments unavailable')).toBeTruthy()
  expect(screen.getByText('Cut off by restart')).toBeTruthy()
})

it('marks a call checked, then enables Resume', async () => {
  const { rerender } = ui(<OutcomeUnknownPanel run={unknownRun('tool-error')} />)
  const resume = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement
  expect(resume.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'I’ve checked, continue' }))
  await waitFor(() => expect(mocks.resolveUnknownOutcome).toHaveBeenCalledWith('run1', 'call-1'))
  expect(await screen.findByText('Checked')).toBeTruthy()
  expect(screen.getByText('Resume is available.')).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement).disabled).toBe(false)
  expect(screen.queryByRole('button', { name: 'I’ve checked, continue' })).toBeNull()

  // The ledger now reports the call as reviewed; the row stays so "Checked" remains visible.
  rerender(<MantineProvider><OutcomeUnknownPanel run={{ ...base, toolExecutions: [{ toolCallId: 'call-1', outcome: 'user-reviewed', reason: 'tool-error' }] }} /></MantineProvider>)
  expect(screen.getByText('Checked')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
  await waitFor(() => expect(mocks.resumeInterruptedRun).toHaveBeenCalledOnce())
})

it('keeps Resume disabled until every unknown call is checked', async () => {
  const run: Run = { ...base, toolExecutions: [
    { toolCallId: 'call-1', outcome: 'Outcome unknown' }, { toolCallId: 'call-2', outcome: 'Outcome unknown', reason: 'result-too-large' },
  ] }
  ui(<OutcomeUnknownPanel run={run} />)
  const buttons = screen.getAllByRole('button', { name: 'I’ve checked, continue' })
  expect(buttons).toHaveLength(2)
  fireEvent.click(buttons[0])
  await screen.findByText('Checked')
  expect((screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByText('Resume is available.')).toBeNull()
})

it('shows a failure to mark a call as checked', async () => {
  mocks.resolveUnknownOutcome.mockResolvedValue(false)
  ui(<OutcomeUnknownPanel run={unknownRun()} />)
  fireEvent.click(screen.getByRole('button', { name: 'I’ve checked, continue' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Could not mark the call as checked.')
  expect((screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement).disabled).toBe(true)
})

it('Leave stopped dismisses the panel', () => {
  ui(<OutcomeUnknownPanel run={unknownRun()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Leave stopped' }))
  expect(screen.queryByText('Outcome unknown: check before continuing')).toBeNull()
})

it('has no Resume for a budget-stopped run, and nothing for runs that are not stopped', () => {
  const { unmount } = ui(<OutcomeUnknownPanel run={{ ...unknownRun(), status: 'budget-exhausted' }} />)
  expect(screen.getByText('Outcome unknown: check before continuing')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
  unmount()
  ui(<OutcomeUnknownPanel run={{ ...unknownRun(), status: 'running' }} />)
  expect(screen.queryByText('Outcome unknown: check before continuing')).toBeNull()
})

it('words every reason', () => {
  const t = (text: string) => text
  expect(['result-invalid', 'result-too-large', 'not-serializable', 'tool-error', undefined]
    .map((reason) => unknownReasonText(reason as never, t).label))
    .toEqual(['Result unusable', 'Result too large', 'Result not saved', 'Tool error', 'Cut off by restart'])
})
