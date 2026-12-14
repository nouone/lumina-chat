// @vitest-environment jsdom
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RunQuitGuard } from './RunQuitGuard'

const mocks = vi.hoisted(() => ({
  request: undefined as undefined | (() => void),
  finishRunQuit: vi.fn(),
  list: vi.fn(),
  stopRunsForQuit: vi.fn(),
}))
vi.mock('@/platform', () => ({
  default: {
    onRunQuitRequest: (callback: () => void) => {
      mocks.request = callback
      return () => { mocks.request = undefined }
    },
    finishRunQuit: mocks.finishRunQuit,
  },
}))
vi.mock('@/stores/run-history', () => ({
  initializeRunLedger: async () => ({ list: mocks.list }),
  stopRunsForQuit: mocks.stopRunsForQuit,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (text: string, values?: Record<string, string>) => text.replace(/{{(\w+)}}/g, (_, key) => String(values?.[key])),
  }),
}))

beforeEach(() => {
  vi.resetAllMocks()
  mocks.request = undefined
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  mocks.finishRunQuit.mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const running = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `r${index}`, status: 'running' }))
const ui = () => render(<MantineProvider><RunQuitGuard /></MantineProvider>)
const askToQuit = () => act(async () => { mocks.request?.() })

it('shows no dialog until Quit is requested, and none when nothing is running any more', async () => {
  mocks.list.mockResolvedValue([{ id: 'done', status: 'completed' }, { id: 'waiting', status: 'waiting' }])
  ui()
  expect(screen.queryByRole('dialog')).toBeNull()
  await askToQuit()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mocks.finishRunQuit).toHaveBeenCalledExactlyOnceWith('stop')
})

it('asks how many runs are active, with Keep running in tray as the default', async () => {
  mocks.list.mockResolvedValue([...running(2), { id: 'done', status: 'completed' }])
  ui()
  await askToQuit()
  expect(await screen.findByRole('dialog', { name: '2 runs are active' })).toBeTruthy()
  const keep = screen.getByRole('button', { name: 'Keep running in tray' })
  expect(keep.hasAttribute('data-autofocus')).toBe(true)
  expect(screen.getByRole('button', { name: 'Stop and quit' })).toBeTruthy()
  expect(mocks.finishRunQuit).not.toHaveBeenCalled()
})

it('says "1 run is active" for one run', async () => {
  mocks.list.mockResolvedValue(running(1))
  ui()
  await askToQuit()
  expect(await screen.findByRole('dialog', { name: '1 run is active' })).toBeTruthy()
})

it('keeps the runs going in the tray', async () => {
  mocks.list.mockResolvedValue(running(2))
  ui()
  await askToQuit()
  fireEvent.click(await screen.findByRole('button', { name: 'Keep running in tray' }))
  expect(mocks.finishRunQuit).toHaveBeenCalledExactlyOnceWith('keep')
  expect(mocks.stopRunsForQuit).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows Stopping N runs… until states are saved, then quits', async () => {
  mocks.list.mockResolvedValue(running(2))
  let saved!: () => void
  mocks.stopRunsForQuit.mockReturnValue(new Promise<number>((resolve) => { saved = () => resolve(2) }))
  ui()
  await askToQuit()
  fireEvent.click(await screen.findByRole('button', { name: 'Stop and quit' }))
  expect(await screen.findByText('Stopping 2 runs…')).toBeTruthy()
  expect(screen.getByRole('status').textContent).toBe('Saving run states. Lumina will quit when this is done.')
  expect(screen.queryByRole('button')).toBeNull()
  expect(mocks.finishRunQuit).not.toHaveBeenCalled()

  await act(async () => saved())
  await waitFor(() => expect(mocks.finishRunQuit).toHaveBeenCalledExactlyOnceWith('stop'))
})

it('still quits if a run could not be stopped, leaving it to startup recovery', async () => {
  mocks.list.mockResolvedValue(running(1))
  mocks.stopRunsForQuit.mockRejectedValue(new Error('disk'))
  ui()
  await askToQuit()
  fireEvent.click(await screen.findByRole('button', { name: 'Stop and quit' }))
  await waitFor(() => expect(mocks.finishRunQuit).toHaveBeenCalledExactlyOnceWith('stop'))
})

it('keeps runs going if they cannot be read', async () => {
  mocks.list.mockRejectedValue(new Error('unavailable'))
  ui()
  await askToQuit()
  await waitFor(() => expect(mocks.finishRunQuit).toHaveBeenCalledExactlyOnceWith('keep'))
  expect(screen.queryByRole('dialog')).toBeNull()
})
