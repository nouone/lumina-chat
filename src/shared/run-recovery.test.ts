import { describe, expect, it } from 'vitest'
import {
  formatRunTooltip,
  parseRunQuitChoice,
  parseRunStopNotice,
  parseRunSummary,
  runStopNotificationBody,
} from './run-recovery'

describe('run recovery messages', () => {
  it('accepts only well-formed run summaries from the renderer', () => {
    expect(parseRunSummary({ running: 1, waiting: 0 })).toEqual({ running: 1, waiting: 0 })
    for (const bad of [undefined, null, 'x', {}, { running: -1, waiting: 0 }, { running: 1.5, waiting: 0 }, { running: 1, waiting: '0' }]) {
      expect(parseRunSummary(bad)).toBeUndefined()
    }
  })

  it('accepts only the three stop kinds, with ids', () => {
    expect(parseRunStopNotice({ runId: 'r', sessionId: 's', kind: 'outcome-unknown', extra: 1 }))
      .toEqual({ runId: 'r', sessionId: 's', kind: 'outcome-unknown' })
    for (const bad of [{ runId: 'r', sessionId: 's', kind: 'completed' }, { runId: '', sessionId: 's', kind: 'interrupted' }, { sessionId: 's', kind: 'interrupted' }, null]) {
      expect(parseRunStopNotice(bad)).toBeUndefined()
    }
  })

  it('accepts only keep or stop for the quit guard', () => {
    expect(parseRunQuitChoice('keep')).toBe('keep')
    expect(parseRunQuitChoice('stop')).toBe('stop')
    expect(parseRunQuitChoice('quit')).toBeUndefined()
  })

  it('words the tray tooltip from run counts', () => {
    expect(formatRunTooltip({ running: 0, waiting: 0 })).toBe('Lumina Chat · idle')
    expect(formatRunTooltip({ running: 1, waiting: 1 })).toBe('Lumina Chat · 1 running, 1 waiting for approval')
    expect(formatRunTooltip({ running: 3, waiting: 0 })).toBe('Lumina Chat · 3 running')
    expect(formatRunTooltip({ running: 0, waiting: 2 })).toBe('Lumina Chat · 2 waiting for approval')
  })

  it('words a notification for each stop kind', () => {
    expect(runStopNotificationBody('outcome-unknown')).toBe('A run needs a look: outcome unknown. Open the chat to review it.')
    expect(runStopNotificationBody('interrupted')).toContain('interrupted')
    expect(runStopNotificationBody('budget-stopped')).toContain('budget')
  })
})
