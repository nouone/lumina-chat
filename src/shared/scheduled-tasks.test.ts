import { describe, expect, it } from 'vitest'
import { describeSchedule, nextOccurrence } from './scheduled-tasks'

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()

describe('scheduled task schedules', () => {
  it('once fires only in the future', () => {
    expect(nextOccurrence({ kind: 'once', at: at(2026, 12, 24, 7) }, at(2026, 12, 23, 8))).toBe(at(2026, 12, 24, 7))
    expect(nextOccurrence({ kind: 'once', at: at(2026, 12, 22, 7) }, at(2026, 12, 23, 8))).toBeUndefined()
  })

  it('every steps from its anchor and skips missed occurrences', () => {
    const anchor = at(2026, 12, 23, 8)
    expect(nextOccurrence({ kind: 'every', minutes: 60 }, at(2026, 12, 23, 7), anchor)).toBe(anchor)
    expect(nextOccurrence({ kind: 'every', minutes: 60 }, at(2026, 12, 23, 11, 30), anchor)).toBe(at(2026, 12, 23, 12))
  })

  it('daily picks the next allowed day at the time', () => {
    // 2026-12-23 is a Wednesday.
    expect(nextOccurrence({ kind: 'daily', time: '07:00' }, at(2026, 12, 23, 8))).toBe(at(2026, 12, 24, 7))
    expect(nextOccurrence({ kind: 'daily', time: '09:30' }, at(2026, 12, 23, 8))).toBe(at(2026, 12, 23, 9, 30))
    expect(nextOccurrence({ kind: 'daily', time: '07:00', days: [1] }, at(2026, 12, 23, 8))).toBe(at(2026, 12, 28, 7))
  })

  it('describes schedules in plain words', () => {
    expect(describeSchedule({ kind: 'every', minutes: 120 })).toBe('every 2 hours')
    expect(describeSchedule({ kind: 'every', minutes: 30 })).toBe('every 30 minutes')
    expect(describeSchedule({ kind: 'daily', time: '07:00', days: [1, 5] })).toBe('daily at 07:00 on Mon, Fri')
  })
})
