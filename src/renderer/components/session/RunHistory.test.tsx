// @vitest-environment jsdom
import { createMemoryHistory, createRootRoute, createRouter, defaultStringifySearch, RouterProvider } from '@tanstack/react-router'
import { IDBFactory } from 'fake-indexeddb'
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRunLedger, type Run } from '@/storage/RunLedger'
import { initializeRunLedger } from '@/stores/run-history'
import { RunHeader, RunHistoryContent, RunHistoryDialog } from './RunHistory'

const readSessionMessages = vi.hoisted(() => vi.fn(async ({ messageIds }: { messageIds: string[] }) => ({
  messages: messageIds.map((id) => ({
    id,
    role: 'user',
    contentParts: [{ type: 'text', text: id === 'send1' ? 'First prompt\nMore detail' : 'Second prompt' }],
  })),
})))
vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions: { readSessionMessages } } }))

const session = vi.hoisted(() => ({ name: 'Current chat' }))
vi.mock('@/hooks/useSessionPresentation', () => ({ useSessionPresentation: () => ({ header: session, isFetching: false }) }))
vi.mock('@/stores/run-history', () => ({ initializeRunLedger: vi.fn(), cancelTrackedRun: vi.fn() }))
const continuation = vi.hoisted(() => ({ findSafeRunReply: vi.fn(), continueBudgetedRun: vi.fn() }))
vi.mock('@/stores/continue-budgeted-run', () => continuation)
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (text: string, values?: Record<string, string>) =>
      text.replace(/{{(\w+)}}/g, (_, key) => String(values?.[key])),
  }),
}))

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  session.name = 'Current chat'
})

const run: Run = {
  id: 'run1',
  sessionName: 'Untitled',
  usage: { totalTokens: 42 },
  sessionId: 'session1',
  userMessageId: 'send1',
  status: 'completed',
  startedAt: Date.now() - 4000,
  finishedAt: Date.now(),
  events: [
    { kind: 'running', sequence: 1, at: 1000 },
    { kind: 'reply-linked', sequence: 2, at: 2000 },
    { kind: 'completed', sequence: 3, at: 3000 },
  ],
}

it('shows no run controls for legacy chats and links the latest run from the header', () => {
  const onView = vi.fn()
  const { rerender } = render(<MantineProvider><RunHeader onView={onView} /></MantineProvider>)
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<MantineProvider><RunHeader run={run} onView={onView} /></MantineProvider>)
  expect(screen.getByRole('status').textContent).toBe('Completed')
  expect(screen.getByText('4s')).toBeTruthy()
  const link = screen.getByRole('button', { name: 'View run' })
  link.focus()
  expect(document.activeElement).toBe(link)
  fireEvent.click(link)
  expect(onView).toHaveBeenCalledWith('run1')
})

it('shows the selected run after a remount and keeps the timeline ordered', async () => {
  const onSelect = vi.fn()
  const list = render(
    <MantineProvider><RunHistoryContent runs={[run]} selection="list" onSelect={onSelect} /></MantineProvider>
  )
  fireEvent.click(await screen.findByRole('button', { name: /First prompt.*Completed/ }))
  expect(onSelect).toHaveBeenCalledWith(run.id)
  list.unmount()
  render(<MantineProvider><RunHistoryContent runs={[run]} selection={run.id} onSelect={onSelect} /></MantineProvider>)
  expect(within(screen.getByRole('list')).getAllByRole('listitem').map((item) => item.querySelector('.mantine-Badge-label')?.textContent))
    .toEqual(['Running', 'Reply linked', 'Completed'])
  expect(screen.getByRole('button', { name: 'Back to run history' })).toBeTruthy()
})

it('keeps the summary when event detail is past its retention window', () => {
  const old = { ...run, finishedAt: Date.now() - 91 * 24 * 60 * 60 * 1000 }
  render(<MantineProvider><RunHistoryContent runs={[old]} selection={run.id} onSelect={vi.fn()} /></MantineProvider>)
  expect(screen.getByText('Completed')).toBeTruthy()
  expect(screen.getByText(/This is the run summary/)).toBeTruthy()
  expect(screen.queryByRole('list')).toBeNull()
})

it('opens a deep link using the same persisted run after a router reload', async () => {
  const factory = new IDBFactory()
  const ledger = createRunLedger(factory)
  const created = await ledger.start({ sessionId: 's', userMessageId: 'u' })
  if (!created) throw new Error('Expected a run')
  await ledger.setStatus(created.id, 'completed')
  const href = '/' + defaultStringifySearch({ runHistory: created.id })
  const root = createRootRoute({ component: RunHistoryDialog })

  const mount = () => {
    vi.mocked(initializeRunLedger).mockResolvedValue(createRunLedger(factory))
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [href] }) })
    return render(<MantineProvider><RouterProvider router={router} /></MantineProvider>)
  }
  const first = mount()
  expect(await screen.findByRole('dialog', { name: 'Run history' })).toBeTruthy()
  expect(await screen.findByRole('list')).toBeTruthy()
  first.unmount()
  mount()
  expect(await screen.findByRole('dialog', { name: 'Run history' })).toBeTruthy()
  const list = await screen.findByRole('list')
  expect(within(list).getAllByRole('listitem').map((item) => item.querySelector('.mantine-Badge-label')?.textContent))
    .toEqual(['Running', 'Completed'])
})

it('uses the live chat name and shows existing usage and the chat link in detail', async () => {
  const onOpenChat = vi.fn()
  const view = (selection: string) => (
    <MantineProvider><RunHistoryContent runs={[run]} selection={selection} onSelect={vi.fn()} onOpenChat={onOpenChat} /></MantineProvider>
  )
  const { rerender } = render(view('list'))
  expect(await screen.findByText('First prompt')).toBeTruthy()
  expect(screen.getByText('Current chat')).toBeTruthy()
  expect(screen.queryByText('Untitled')).toBeNull()
  session.name = 'Renamed chat'
  rerender(view(run.id))
  expect(screen.getByText('Renamed chat')).toBeTruthy()
  expect(screen.getByText('42')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Open in chat' }))
  expect(onOpenChat).toHaveBeenCalledWith(run.sessionId)
})

it('lists distinct first-line prompts and distinct admission outcomes for the same chat', async () => {
  const admission = (sequence: number, toolCallId: string, outcome: 'denied' | 'approved'): Run['events'][number] => ({
    kind: 'tool-admission', sequence, at: 5000, admission: { tool: 'run_command', toolCallId, outcome, actionClass: 'read' },
  })
  const first: Run = {
    ...run,
    events: [...run.events, admission(4, 'denied', 'denied'), admission(5, 'denied', 'denied')],
  }
  const second: Run = {
    ...run, id: 'run2', userMessageId: 'send2',
    events: [...run.events, admission(4, 'one', 'approved'), admission(5, 'two', 'approved')],
  }
  render(<MantineProvider><RunHistoryContent runs={[first, second]} selection="list" onSelect={vi.fn()} /></MantineProvider>)
  expect(await screen.findByRole('button', { name: /First prompt.*Current chat.*Completed.*1 denied/ })).toBeTruthy()
  expect(await screen.findByRole('button', { name: /Second prompt.*Current chat.*Completed.*2 approvals/ })).toBeTruthy()
  expect(screen.queryByText('More detail')).toBeNull()
})

it('shows the exhausted limit, offers confirmation and applies the extension only after confirmation', async () => {
  const stopped: Run = { ...run, limits: { toolCalls: 100 }, status: 'budget-exhausted', budgetStop: 'toolCalls' }
  continuation.findSafeRunReply.mockResolvedValue({ id: 'reply' })
  continuation.continueBudgetedRun.mockResolvedValue(true)
  render(<MantineProvider><RunHistoryContent runs={[stopped]} selection={stopped.id} onSelect={vi.fn()} /></MantineProvider>)
  expect(screen.getByText('The run reached its tool-call limit.')).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with 25 more tool calls' }))
  expect(continuation.continueBudgetedRun).not.toHaveBeenCalled()
  expect(screen.getByText(/current limit 100.*extension 25.*new limit 125/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Confirm and continue' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and continue' }))
  await act(async () => {})
  expect(continuation.continueBudgetedRun).toHaveBeenCalledWith(stopped, { dimension: 'toolCalls', previous: 100, next: 125 })
})

it('pauses the displayed elapsed time during an approval wait', () => {
  vi.useFakeTimers()
  const startedAt = Date.now() - 8000
  const waiting: Run = {
    ...run,
    startedAt,
    finishedAt: undefined,
    status: 'waiting',
    events: [
      { kind: 'running', sequence: 1, at: startedAt },
      { kind: 'waiting', sequence: 2, at: startedAt + 5000 },
    ],
  }
  render(<MantineProvider><RunHeader run={waiting} onView={vi.fn()} /></MantineProvider>)
  expect(screen.getByText('0:05')).toBeTruthy()
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByText('0:05')).toBeTruthy()
})

it('ticks in minutes and seconds while active', () => {
  vi.useFakeTimers()
  const startedAt = Date.now() - 8000
  render(<MantineProvider><RunHeader run={{ ...run, startedAt, finishedAt: undefined, status: 'running' }} onView={vi.fn()} /></MantineProvider>)
  expect(screen.getByText('0:08')).toBeTruthy()
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByText('0:09')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'View run' })).toBeNull()
})
