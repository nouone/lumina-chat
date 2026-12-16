// @vitest-environment jsdom
// Slice 7h pass 4: Judge card controls send identifiers to the main-host service when the flag is on.
import { MantineProvider } from '@mantine/core'
import { fireEvent, screen } from '@testing-library/react'
import type { ComponentProps, ReactElement } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { render } from '@/test-utils'
import { ExecutorJudgePartUI } from './ExecutorJudgePartUI'

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn(
    (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(() => true),
      removeEventListener: vi.fn(() => true),
      dispatchEvent: vi.fn(() => false),
    })
  ),
})

const mocks = vi.hoisted(() => ({
  judgeAnswer: vi.fn(async () => ({ status: 'ok' })),
  client: undefined as undefined | { judgeAnswer: (...args: unknown[]) => Promise<unknown> },
  controller: {
    isPaused: false,
    isRunning: false,
    approve: vi.fn(),
    reject: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  },
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/packages/executor-judge/judge-session', () => ({
  getJudgeSessionController: () => mocks.controller,
}))
vi.mock('@/packages/basic-chat-run-client', () => ({
  mainBasicChatClient: () => mocks.client,
}))

type CardPart = ComponentProps<typeof ExecutorJudgePartUI>['part']

function renderCard(ui: ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>)
}

function part(overrides: Partial<CardPart> = {}): CardPart {
  return {
    type: 'executor-judge',
    runId: 'ejtest01',
    reviewId: 'review-1',
    mode: 'supervised',
    status: 'awaiting_approval',
    cycle: 1,
    maxCycles: 3,
    issues: ['Major: fix'],
    ...overrides,
  } as CardPart
}

describe('ExecutorJudgePartUI service controls (7h pass 4)', () => {
  beforeEach(() => {
    mocks.client = undefined
    mocks.judgeAnswer.mockClear()
    for (const fn of Object.values(mocks.controller)) {
      if (fn && typeof fn === 'object' && 'mockClear' in fn) (fn as ReturnType<typeof vi.fn>).mockClear()
    }
  })

  test('approve and reject send identifiers to the service when the flag is on', () => {
    mocks.client = { judgeAnswer: mocks.judgeAnswer }
    renderCard(<ExecutorJudgePartUI part={part()} sessionId="s1" />)
    fireEvent.click(screen.getByTestId('judge-approve-ejtest01'))
    fireEvent.click(screen.getByTestId('judge-reject-ejtest01'))
    expect(mocks.judgeAnswer).toHaveBeenNthCalledWith(1, { sessionId: 's1', reviewId: 'review-1', action: 'approve' })
    expect(mocks.judgeAnswer).toHaveBeenNthCalledWith(2, { sessionId: 's1', reviewId: 'review-1', action: 'reject' })
    expect(mocks.controller.approve).not.toHaveBeenCalled()
  })

  test('cancel and pause send service commands for a running review', () => {
    mocks.client = { judgeAnswer: mocks.judgeAnswer }
    renderCard(<ExecutorJudgePartUI part={part({ status: 'running', issues: undefined })} sessionId="s1" />)
    fireEvent.click(screen.getByTestId('judge-cancel-ejtest01'))
    expect(mocks.judgeAnswer).toHaveBeenCalledWith({ sessionId: 's1', reviewId: 'review-1', action: 'cancel' })
    expect(mocks.controller.cancel).not.toHaveBeenCalled()
  })

  test('falls back to the renderer controller when the flag is off', () => {
    renderCard(<ExecutorJudgePartUI part={part()} sessionId="s1" />)
    fireEvent.click(screen.getByTestId('judge-approve-ejtest01'))
    expect(mocks.controller.approve).toHaveBeenCalled()
    expect(mocks.judgeAnswer).not.toHaveBeenCalled()
  })
})
