// @vitest-environment jsdom
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RunFileChanges } from './RunFileChanges'

const bridge = vi.hoisted(() => ({ list: vi.fn(), rewind: vi.fn() }))
vi.mock('@/platform/run-checkpoints', () => ({ runCheckpoints: bridge }))
vi.mock('@/stores/run-history', () => ({ runHistoryEnabled: true, initializeRunLedger: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, values?: Record<string, string | number>) =>
      text.replace(/{{(\w+)}}/g, (_, key) => String(values?.[key])),
  }),
}))

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  ;(window as unknown as { electronAPI: unknown }).electronAPI = { invoke: vi.fn() }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('lists changed files tagged edited and created, then rewinds after an inline confirm', async () => {
  bridge.list.mockResolvedValue([
    { path: 'notes.md', kind: 'edited' },
    { path: 'fresh/new.txt', kind: 'created' },
  ])
  bridge.rewind.mockResolvedValue({ restored: ['notes.md', 'fresh/new.txt'], conflicts: [], unavailable: [] })
  render(<MantineProvider><RunFileChanges runId="run1" active={false} /></MantineProvider>)

  fireEvent.click(await screen.findByRole('button', { name: '2 files changed' }))
  expect(await screen.findByText('Edited')).toBeTruthy()
  expect(screen.getByText('Created')).toBeTruthy()
  expect(screen.getByText('notes.md')).toBeTruthy()
  expect(screen.getByText('fresh/new.txt')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Rewind' }))
  expect(screen.getByText(/Rewind this run's file changes\? 1 edited files go back to how they were, and 1 created files are deleted/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Rewind' }))
  expect(await screen.findByText('Rewound: 2 files restored.')).toBeTruthy()
  expect(bridge.rewind).toHaveBeenCalledWith('run1')
})

it('disables Rewind while the run is active with a stop hint', async () => {
  bridge.list.mockResolvedValue([{ path: 'a.txt', kind: 'edited' }])
  render(<MantineProvider><RunFileChanges runId="run1" active /></MantineProvider>)

  await screen.findByRole('button', { name: '1 files changed' })
  const rewind = screen.getByRole<HTMLButtonElement>('button', { name: 'Rewind' })
  expect(rewind.disabled).toBe(true)
  fireEvent.click(rewind)
  expect(screen.queryByText(/Rewind this run's file changes/)).toBeNull()
})

it('reports partial rewind results with kept versions and missing snapshots', async () => {
  bridge.list.mockResolvedValue([
    { path: 'a.txt', kind: 'edited' },
    { path: 'b.txt', kind: 'created' },
    { path: 'c.txt', kind: 'edited' },
  ])
  bridge.rewind.mockResolvedValue({ restored: ['a.txt'], conflicts: ['b.txt'], unavailable: ['c.txt'] })
  render(<MantineProvider><RunFileChanges runId="run1" active={false} /></MantineProvider>)

  await screen.findByRole('button', { name: '3 files changed' })
  fireEvent.click(screen.getByRole('button', { name: 'Rewind' }))
  fireEvent.click(screen.getByRole('button', { name: 'Rewind' }))
  expect(await screen.findByText('Rewound: 1 files restored.')).toBeTruthy()
  expect(screen.getByText("Kept your version: b.txt (changed after this run, so it wasn't touched)")).toBeTruthy()
  expect(screen.getByText('The snapshot for c.txt is no longer available.')).toBeTruthy()
})