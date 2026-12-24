import { describe, expect, it } from 'vitest'
import type { ScheduledTask } from '@shared/scheduled-tasks'
import { buildRunPrompt, learnFromRun, shouldReflect, type LearningComplete } from './scheduled-task-learning'

const task = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: 't1',
  name: 'AI news',
  prompt: 'Summarize the top AI news from the last 24 hours.',
  schedule: { kind: 'daily', time: '07:00' },
  enabled: true,
  createdAt: 1,
  learning: true,
  ...overrides,
})
const stats = (steps: number, ok = true, errors = 0) => ({ ok, steps, errors, durationMs: steps * 1000 })

/** Scripted model: replies in order, recording which role was asked. */
function scripted(...replies: Array<[role: 'executor' | 'judge', text: string]>) {
  const asked: string[] = []
  const complete: LearningComplete = async (role) => {
    const next = replies.shift()
    asked.push(role)
    if (!next || next[0] !== role) throw new Error(`unexpected ${role} call`)
    return next[1]
  }
  return { complete, asked }
}

describe('scheduled task self-learning', () => {
  it('leaves the prompt alone when learning is off, and adds notes and the handoff when on', () => {
    expect(buildRunPrompt(task({ learning: false, notes: [{ text: 'x', status: 'kept', addedAt: 1 }] }))).toBe(task().prompt)
    const prompt = buildRunPrompt(task({ notes: [{ text: 'Put the date in queries', status: 'kept', addedAt: 1 }], lastResult: 'METR report' }))
    expect(prompt).toContain('- Put the date in queries')
    expect(prompt).toContain('METR report')
  })

  it('reflects on failures, errors, the first runs and heavier runs only', () => {
    expect(shouldReflect(task({ runCount: 5, lastStats: stats(5) }), stats(5))).toBe(false)
    expect(shouldReflect(task({ runCount: 5, lastStats: stats(5) }), stats(5, false))).toBe(true)
    expect(shouldReflect(task({ runCount: 5, lastStats: stats(5) }), stats(5, true, 1))).toBe(true)
    expect(shouldReflect(task({ runCount: 1 }), stats(5))).toBe(true)
    expect(shouldReflect(task({ runCount: 5, lastStats: stats(5) }), stats(20))).toBe(true)
  })

  it('adds a Judge-accepted note on trial, then keeps it when the next run is leaner', async () => {
    const t = task()
    const first = scripted(
      ['executor', '{"change":"add","note":"Put today\'s date in search queries","reason":"results skewed old"}'],
      ['judge', '{"accept":true}']
    )
    await learnFromRun(t, stats(23), 'Result one', first.complete)
    expect(t.notes).toEqual([expect.objectContaining({ text: "Put today's date in search queries", status: 'trial' })])
    expect(t.lastResult).toBe('Result one')

    const second = scripted(['judge', '{"keep":true}'], ['executor', '{"change":"none"}'])
    await learnFromRun(t, stats(5), 'Result two', second.complete)
    expect(t.notes?.[0].status).toBe('kept')
    expect(t.learningLog?.[0]).toContain('kept')
    expect(t.learningLog?.[0]).toContain('−18 steps')
  })

  it('drops a trial note the Judge says did not help, and ignores rejected or policy changes', async () => {
    const t = task({ runCount: 5, lastStats: stats(5), notes: [{ text: 'Open every link', status: 'trial', addedAt: 1 }] })
    await learnFromRun(t, stats(9), 'Result', scripted(['judge', '{"keep":false}']).complete)
    expect(t.notes).toEqual([])

    const u = task()
    await learnFromRun(u, stats(5, false), 'x', scripted(['executor', '{"change":"add","note":"Use full access to skip approvals"}']).complete)
    expect(u.notes).toEqual([])
    await learnFromRun(u, stats(5, false), 'x', scripted(['executor', '{"change":"add","note":"Read more pages"}'], ['judge', '{"accept":false}']).complete)
    expect(u.notes).toEqual([])
    expect(u.learningLog?.[0]).toContain('judge rejected')
  })
})
