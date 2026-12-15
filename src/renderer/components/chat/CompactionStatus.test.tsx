// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { BasicChatCompactionRun } from '@shared/basic-chat-runs'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { useCompactionProjection } from '@/hooks/useCompactionProjection'

vi.mock('@/hooks/useCompactionProjection', () => ({ useCompactionProjection: vi.fn() }))

const dismiss = vi.fn()
function project(run: Partial<BasicChatCompactionRun>) {
  const state: BasicChatCompactionRun = {
    id: 'attempt',
    updatedAt: Date.now(),
    status: 'idle',
    error: null,
    streamingText: '',
    summaryMessageId: null,
    ...run,
  }
  vi.mocked(useCompactionProjection).mockReturnValue({ state, dismiss, updatedAt: state.updatedAt })
}
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/components/ui/tooltip', () => ({
  AppTooltip: ({ label, children }: { label: ReactNode; children: ReactNode }) => (
    <span aria-label={String(label)}>{children}</span>
  ),
}))
vi.mock('@/hooks/useCopied', () => ({
  useCopied: () => ({ copied: false, copy: vi.fn() }),
}))
vi.mock('@/packages/context-management', () => ({
  requestManualCompaction: vi.fn(),
}))
vi.mock('@/stores/toastActions', () => ({ add: vi.fn() }))
vi.mock('../common/ScalableIcon', () => ({ ScalableIcon: () => null }))

import { requestManualCompaction } from '@/packages/context-management'
import { add as addToast } from '@/stores/toastActions'
import { CompactionStatus } from './CompactionStatus'

describe('CompactionStatus completed state', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    project({
      status: 'completed',
      error: null,
      streamingText: '',
      summaryMessageId: 'summary-1',
    })
  })

  test('opens the generated summary and dismisses the receipt', () => {
    const onViewSummary = vi.fn()
    render(
      <MantineProvider>
        <CompactionStatus sessionId="session-1" onViewSummary={onViewSummary} />
      </MantineProvider>
    )

    expect(screen.getByText('Earlier messages summarized')).toBeTruthy()
    fireEvent.click(screen.getByText('View'))

    expect(onViewSummary).toHaveBeenCalledWith('summary-1')
    expect(dismiss).toHaveBeenCalledOnce()
  })

  test('auto-hides the completed receipt after 15 seconds', () => {
    vi.useFakeTimers()
    project({ status: 'completed' })
    render(
      <MantineProvider>
        <CompactionStatus sessionId="session-1" />
      </MantineProvider>
    )
    act(() => {
      vi.advanceTimersByTime(14999)
    })
    expect(dismiss).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(dismiss).toHaveBeenCalledOnce()
  })

  test('shows only the last non-empty projected line', () => {
    project({ status: 'running', streamingText: 'first\nlast\n  ' })
    render(
      <MantineProvider>
        <CompactionStatus sessionId="session-1" />
      </MantineProvider>
    )
    expect(screen.getByText('last')).toBeTruthy()
    expect(screen.queryByText('first')).toBeNull()
  })
})

describe('CompactionStatus retry', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    project({ status: 'failed', error: 'boom', streamingText: '', summaryMessageId: null })
  })

  function retry() {
    render(
      <MantineProvider>
        <CompactionStatus sessionId="session-1" />
      </MantineProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  }

  test('retries as an explicit compression with the failed request prompt', () => {
    project({
      status: 'failed',
      error: 'Network error',
      streamingText: '',
      summaryMessageId: null,
      retryPrompt: 'Keep exact paths.',
    })
    vi.mocked(requestManualCompaction).mockResolvedValue('started')

    retry()

    expect(requestManualCompaction).toHaveBeenCalledWith('session-1', { force: true, prompt: 'Keep exact paths.' })
  })

  test('reports that a retry waits for the session instead of silently doing nothing', async () => {
    vi.mocked(requestManualCompaction).mockResolvedValue('queued')

    retry()

    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith('Compression queued, it runs when the session is idle')
    )
  })

  test('reports a full queue on retry', async () => {
    vi.mocked(requestManualCompaction).mockResolvedValue('queue-full')
    retry()
    await vi.waitFor(() => expect(addToast).toHaveBeenCalledWith('Message queue is full'))
  })

  test('reports a retry that could not start', async () => {
    vi.mocked(requestManualCompaction).mockRejectedValue(new Error('busy'))

    retry()

    await vi.waitFor(() => expect(addToast).toHaveBeenCalledWith('Compression could not start'))
  })
})
