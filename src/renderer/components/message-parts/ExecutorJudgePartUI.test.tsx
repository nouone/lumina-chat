// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { fireEvent, screen } from '@testing-library/react'
import type { ComponentProps, ReactElement } from 'react'
import { describe, expect, test, vi } from 'vitest'
import { render } from '@/test-utils'
import { ExecutorJudgePartUI, formatUsage } from './ExecutorJudgePartUI'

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

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@/packages/executor-judge/judge-session', () => ({
  getJudgeSessionController: () => ({
    isPaused: false,
    isRunning: false,
    approve: vi.fn(),
    reject: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  }),
}))

type CardPart = ComponentProps<typeof ExecutorJudgePartUI>['part']

function renderCard(ui: ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>)
}

function part(overrides: Partial<CardPart> = {}): CardPart {
  return {
    type: 'executor-judge',
    runId: 'ejtest01',
    mode: 'supervised',
    status: 'pass',
    cycle: 2,
    maxCycles: 3,
    ...overrides,
  } as CardPart
}

describe('formatUsage', () => {
  test('renders real numbers when usage was measured', () => {
    const line = formatUsage(
      part({ executorUsage: { inputTokens: 120, outputTokens: 30 }, judgeUsage: { inputTokens: 400, outputTokens: 60 }, judgeModel: 'Qwen 3.8 Flash (Lamina)' }),
      (key) => key
    )
    expect(line).toContain('Executor: 120 in / 30 out')
    expect(line).toContain('Judge: 400 in / 60 out')
    expect(line).toContain('Qwen 3.8 Flash (Lamina)')
  })

  test('renders nothing for empty usage records instead of 0 in / 0 out', () => {
    expect(formatUsage(part({ executorUsage: {}, judgeUsage: {} }), (key) => key)).toBeNull()
    expect(formatUsage(part(), (key) => key)).toBeNull()
  })

  test('shows the step count and current context for multi-step usage', () => {
    const line = formatUsage(
      part({
        executorUsage: { inputTokens: 1200, outputTokens: 50, steps: 2, currentContextTokens: 700 },
        judgeUsage: { inputTokens: 400, outputTokens: 60 },
      }),
      (key) => key
    )
    expect(line).toContain('Executor: 1.2k in / 50 out · 2 steps, ctx 700')
    // Single-step usage stays on the baseline form (context == input).
    expect(line).toContain('Judge: 400 in / 60 out')
    expect(line).not.toContain('ctx 400')
  })

  test('shows the cached/uncached split only when the cache served tokens', () => {
    const cached = formatUsage(
      part({
        executorUsage: { inputTokens: 173658, outputTokens: 165, cachedInputTokens: 173271, uncachedInputTokens: 387 },
        judgeUsage: { inputTokens: 400, outputTokens: 60, cachedInputTokens: 0, uncachedInputTokens: 400 },
      }),
      (key) => key
    )
    expect(cached).toContain('173.3k cached / 387 uncached')
    // A zero cached share adds nothing: cumulative input already is uncached.
    expect(cached).not.toContain('0 cached')
  })

  test('shows reasoning tokens as a separate subset of the output count', () => {
    const line = formatUsage(
      part({
        executorUsage: { inputTokens: 120, outputTokens: 30, reasoningTokens: 12 },
        judgeUsage: { inputTokens: 400, outputTokens: 60, reasoningTokens: 45 },
      }),
      (key) => key
    )
    expect(line).toContain('Executor: 120 in / 30 out · 12 reasoning')
    expect(line).toContain('Judge: 400 in / 60 out · 45 reasoning')
    // Zero reasoning adds nothing.
    const none = formatUsage(part({ judgeUsage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0 } }), (key) => key)
    expect(none).not.toContain('reasoning')
  })

  test('shows the effective Judge reasoning effort next to the model', () => {
    const line = formatUsage(
      part({
        judgeUsage: { inputTokens: 400, outputTokens: 60 },
        judgeModel: 'Qwen 3.8 Flash (Lamina)',
        judgeReasoningEffort: 'medium',
      }),
      (key) => key
    )
    expect(line).toContain('Judge: 400 in / 60 out (Qwen 3.8 Flash (Lamina) · effort: medium)')
    // Without an effort the footer keeps the plain model suffix.
    const plain = formatUsage(
      part({ judgeUsage: { inputTokens: 400, outputTokens: 60 }, judgeModel: 'X' }),
      (key) => key
    )
    expect(plain).toContain('(X)')
    expect(plain).not.toContain('effort')
  })

  test('compacts large token counts with k and m suffixes', () => {
    const line = formatUsage(
      part({
        executorUsage: { inputTokens: 1234567, outputTokens: 3456 },
        judgeUsage: {
          inputTokens: 70651,
          outputTokens: 2824,
          steps: 11,
          currentContextTokens: 9096,
          cachedInputTokens: 64031,
          uncachedInputTokens: 6620,
        },
      }),
      (key) => key
    )
    expect(line).toContain('Executor: 1.2m in / 3.5k out')
    expect(line).toContain('Judge: 70.7k in / 2.8k out · 11 steps, ctx 9.1k · 64.0k cached / 6.6k uncached')
    // Exact values stay untouched in the run record; only the footer is compact.
  })

  test('appends the measured wall duration per role', () => {
    const line = formatUsage(
      part({
        executorUsage: { inputTokens: 649, outputTokens: 49 },
        executorTiming: { wallMs: 15510, enginePromptMs: 702, engineDecodeMs: 266 },
        judgeUsage: { inputTokens: 654, outputTokens: 149 },
        judgeTiming: { wallMs: 1900 },
      }),
      (key) => key
    )
    expect(line).toContain('Executor: 649 in / 49 out · 15.5s')
    expect(line).toContain('Judge: 654 in / 149 out · 1.9s')
  })
})

describe('ExecutorJudgePartUI verdict summary', () => {
  test('shows a pass summary without a findings toggle', () => {
    renderCard(<ExecutorJudgePartUI part={part({ summary: 'All requirements verified.' })} sessionId="s1" />)
    expect(screen.getByText('All requirements verified.')).toBeTruthy()
    expect(screen.queryByTestId('judge-findings-toggle-ejtest01')).toBeNull()
  })

  test('collapses findings behind a concise count and expands on toggle', () => {
    renderCard(
      <ExecutorJudgePartUI
        part={part({
          status: 'max_cycles',
          issues: ['Missing edge case handling', 'Off-by-one in the loop bound'],
        })}
        sessionId="s1"
      />
    )
    // Concise verdict line only: the detailed findings start collapsed.
    expect(screen.getByText('{{count}} finding(s)')).toBeTruthy()
    expect(screen.queryByText('• Missing edge case handling')).toBeNull()

    fireEvent.click(screen.getByTestId('judge-findings-toggle-ejtest01'))
    expect(screen.getByText('• Missing edge case handling')).toBeTruthy()
    expect(screen.getByText('• Off-by-one in the loop bound')).toBeTruthy()
    expect(screen.getByText('Hide details')).toBeTruthy()
  })

  test('renders the unverified status for runs that could not be verified', () => {
    renderCard(
      <ExecutorJudgePartUI
        part={part({ status: 'unverified', summary: 'Verification tools were unavailable.' })}
        sessionId="s1"
      />
    )
    expect(screen.getByText('Unverified')).toBeTruthy()
    expect(screen.getByText('Verification tools were unavailable.')).toBeTruthy()
  })

  test('keeps technical evidence collapsed behind its own toggle', () => {
    renderCard(
      <ExecutorJudgePartUI
        part={part({ summary: 'All good.', evidence: ['src/a.ts:12 verified by search', 'git diff clean'] })}
        sessionId="s1"
      />
    )
    expect(screen.getByText('{{count}} evidence item(s)')).toBeTruthy()
    expect(screen.queryByText('• src/a.ts:12 verified by search')).toBeNull()

    fireEvent.click(screen.getByTestId('judge-evidence-toggle-ejtest01'))
    expect(screen.getByText('• src/a.ts:12 verified by search')).toBeTruthy()
    expect(screen.getByText('• git diff clean')).toBeTruthy()
    expect(screen.getByText('Hide evidence')).toBeTruthy()
  })

  test('auto-expands findings while awaiting an approval decision', () => {
    renderCard(
      <ExecutorJudgePartUI
        part={part({ status: 'awaiting_approval', issues: ['Broken invariant'] })}
        sessionId="s1"
      />
    )
    expect(screen.getByText('• Broken invariant')).toBeTruthy()
    // The toggle can still collapse the auto-expanded list.
    fireEvent.click(screen.getByTestId('judge-findings-toggle-ejtest01'))
    expect(screen.queryByText('• Broken invariant')).toBeNull()
  })

  test('keeps minor/informational notes collapsed behind their own non-blocking toggle', () => {
    renderCard(
      <ExecutorJudgePartUI
        part={part({
          status: 'pass',
          summary: 'All requirements verified.',
          notes: ['Minor: stale comment in helper', 'Informational: README test count off by one'],
        })}
        sessionId="s1"
      />
    )
    expect(screen.getByText('{{count}} minor/informational finding(s)')).toBeTruthy()
    expect(screen.queryByText('• Minor: stale comment in helper')).toBeNull()

    fireEvent.click(screen.getByTestId('judge-notes-toggle-ejtest01'))
    expect(screen.getByText('• Minor: stale comment in helper')).toBeTruthy()
    expect(screen.getByText('• Informational: README test count off by one')).toBeTruthy()
    expect(screen.getByText('Hide notes')).toBeTruthy()
    // Notes never add a findings toggle on a pass: they do not block approval.
    expect(screen.queryByTestId('judge-findings-toggle-ejtest01')).toBeNull()
  })
})