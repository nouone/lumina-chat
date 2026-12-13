// @vitest-environment jsdom
import { createMemoryHistory, createRootRoute, createRouter, defaultStringifySearch, RouterProvider } from '@tanstack/react-router'
import { IDBFactory } from 'fake-indexeddb'
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRunLedger, type Run } from '@/storage/RunLedger'
import { initializeRunLedger } from '@/stores/run-history'
import { RunHeader, RunHistoryContent, RunHistoryDialog } from './RunHistory'

vi.mock('@/stores/run-history', () => ({ initializeRunLedger: vi.fn() }))
vi.mock('react-i18next', () => ({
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
})

const run: Run = {
  id: 'run1',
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
  expect(screen.getByText('4 s elapsed')).toBeTruthy()
  const link = screen.getByRole('button', { name: 'View run' })
  link.focus()
  expect(document.activeElement).toBe(link)
  fireEvent.click(link)
  expect(onView).toHaveBeenCalledWith('run1')
})

it('shows the selected run after a remount and keeps the timeline ordered', () => {
  const onSelect = vi.fn()
  const list = render(
    <MantineProvider><RunHistoryContent runs={[run]} selection="list" onSelect={onSelect} /></MantineProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: /^Completed/ }))
  expect(onSelect).toHaveBeenCalledWith(run.id)
  list.unmount()
  render(<MantineProvider><RunHistoryContent runs={[run]} selection={run.id} onSelect={onSelect} /></MantineProvider>)
  expect(within(screen.getByRole('list')).getAllByRole('listitem').map((item) => item.textContent?.split(' · ')[0]))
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
  expect(within(list).getAllByRole('listitem').map((item) => item.textContent?.split(' · ')[0]))
    .toEqual(['Running', 'Completed'])
})
