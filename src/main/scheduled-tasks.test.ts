import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createTaskScheduler, type TaskSchedulerDeps } from './scheduled-tasks'

function setup(start = new Date(2026, 11, 23, 8, 0).getTime(), seed?: unknown) {
  let clock = start
  const file = join(mkdtempSync(join(tmpdir(), 'sched-')), 'scheduled-tasks.json')
  if (seed) writeFileSync(file, JSON.stringify(seed))
  const sent: Array<[string, string]> = []
  let chats = 0
  const deps: TaskSchedulerDeps = {
    file,
    now: () => clock,
    createChat: vi.fn(async () => `chat-${++chats}`),
    chatExists: vi.fn(async () => true),
    send: vi.fn(async (chatId: string, prompt: string) => {
      sent.push([chatId, prompt])
    }),
    cancel: vi.fn(async () => undefined),
  }
  const scheduler = createTaskScheduler(deps)
  return { scheduler, deps, sent, file, advance: (ms: number) => (clock += ms), now: () => clock }
}

describe('task scheduler', () => {
  it('runs a due task into its own chat, reuses the chat, and plans the next run', async () => {
    const { scheduler, sent, advance, file } = setup()
    const task = scheduler.save({ name: 'News', prompt: 'Summarize the news', schedule: { kind: 'every', minutes: 60 } })
    expect(task.nextRunAt).toBe(new Date(2026, 11, 23, 9, 0).getTime())
    advance(60 * 60_000)
    await scheduler.tick()
    scheduler.onRun({ sessionId: 'chat-1', status: 'completed' })
    advance(60 * 60_000)
    await scheduler.tick()
    expect(sent).toEqual([
      ['chat-1', 'Summarize the news'],
      ['chat-1', 'Summarize the news'],
    ])
    const saved = JSON.parse(readFileSync(file, 'utf8'))[0]
    expect(saved).toMatchObject({ chatId: 'chat-1', lastOutcome: 'ran', nextRunAt: new Date(2026, 11, 23, 11, 0).getTime() })
  })

  it('skips an occurrence while the previous run is still going', async () => {
    const { scheduler, sent, advance } = setup()
    scheduler.save({ name: 'T', prompt: 'p', schedule: { kind: 'every', minutes: 5 } })
    advance(5 * 60_000)
    await scheduler.tick()
    scheduler.onRun({ sessionId: 'chat-1', status: 'waiting' })
    advance(5 * 60_000)
    await scheduler.tick()
    expect(sent).toHaveLength(1)
    expect(scheduler.list()[0].lastOutcome).toBe('skipped-busy')
  })

  it('catches up once for a run missed while the app was closed, then disables a once-task', async () => {
    const missedAt = new Date(2026, 11, 23, 6, 0).getTime()
    const { scheduler, sent } = setup(undefined, [
      { id: 't1', name: 'Wake', prompt: 'p', schedule: { kind: 'once', at: missedAt }, enabled: true, createdAt: 1, nextRunAt: missedAt },
    ])
    await scheduler.tick(true)
    expect(sent).toHaveLength(1)
    expect(scheduler.list()[0]).toMatchObject({ lastOutcome: 'caught-up', enabled: false })
  })

  it('stops a run after 30 minutes of running time, not counting approval waits', async () => {
    const { scheduler, deps, advance } = setup()
    const task = scheduler.save({ name: 'T', prompt: 'p', schedule: { kind: 'daily', time: '09:00' } })
    await scheduler.runNow(task.id)
    scheduler.onRun({ sessionId: 'chat-1', status: 'running' })
    advance(20 * 60_000)
    scheduler.onRun({ sessionId: 'chat-1', status: 'waiting' })
    advance(60 * 60_000)
    scheduler.onRun({ sessionId: 'chat-1', status: 'running' })
    advance(5 * 60_000)
    await scheduler.tick()
    expect(deps.cancel).not.toHaveBeenCalled()
    advance(6 * 60_000)
    await scheduler.tick()
    expect(deps.cancel).toHaveBeenCalledWith('chat-1')
  })

  it('recreates a deleted chat and records failures', async () => {
    const { scheduler, deps } = setup()
    const task = scheduler.save({ name: 'T', prompt: 'p', schedule: { kind: 'daily', time: '09:00' } })
    await scheduler.runNow(task.id)
    scheduler.onRun({ sessionId: 'chat-1', status: 'completed' })
    vi.mocked(deps.chatExists).mockResolvedValueOnce(false)
    await scheduler.runNow(task.id)
    expect(scheduler.list()[0].chatId).toBe('chat-2')
    scheduler.onRun({ sessionId: 'chat-2', status: 'completed' })
    vi.mocked(deps.send).mockRejectedValueOnce(new Error('Model not found'))
    await scheduler.runNow(task.id)
    expect(scheduler.list()[0]).toMatchObject({ lastOutcome: 'failed', lastError: 'Model not found' })
  })
})
