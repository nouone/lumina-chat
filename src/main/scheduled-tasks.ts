/**
 * Phase 2 scheduler (docs/Phase-2-scheduled-assistants.md): one JSON file, one timer.
 * Each occurrence sends the task's prompt into the task's own chat through the same
 * path a phone send takes, so approvals, notifications and history all just work.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  nextOccurrence,
  SCHEDULED_RUN_MAX_MS,
  type ScheduledTask,
  type ScheduledTaskInput,
  ScheduledTaskInputSchema,
  type ScheduledTaskOutcome,
} from '@shared/scheduled-tasks'
import { buildRunPrompt } from './scheduled-task-learning'

export interface TaskSchedulerDeps {
  file: string
  now?: () => number
  /** Makes the task's chat (Assistant/model applied, desktop selection untouched); returns its id. */
  createChat(task: ScheduledTask): Promise<string>
  chatExists(chatId: string): Promise<boolean>
  send(chatId: string, prompt: string): Promise<void>
  cancel(chatId: string): Promise<void>
  onChange?(tasks: ScheduledTask[]): void
  /** A learning task's run ended: learn from it (updates the task in place; the scheduler saves). */
  onRunFinished?(task: ScheduledTask, chatId: string, status: string): Promise<void>
  log?(message: string): void
}

const TICK_MS = 30_000
/** A due time older than this at launch was missed while Lumina was closed. */
const CATCH_UP_AFTER_MS = 2 * 60_000

type RunState = { active: boolean; runningSince?: number; usedMs: number }

export function createTaskScheduler(deps: TaskSchedulerDeps) {
  const now = () => deps.now?.() ?? Date.now()
  let tasks: ScheduledTask[] = []
  try {
    if (existsSync(deps.file)) {
      const saved = JSON.parse(readFileSync(deps.file, 'utf8'))
      if (Array.isArray(saved)) tasks = saved
    }
  } catch (error) {
    deps.log?.(`[scheduled] could not read tasks: ${String(error)}`)
  }
  const save = () => {
    mkdirSync(dirname(deps.file), { recursive: true })
    const temp = `${deps.file}.tmp`
    writeFileSync(temp, JSON.stringify(tasks, null, 1))
    renameSync(temp, deps.file)
    deps.onChange?.(list())
  }
  const list = () => tasks.map((task) => ({ ...task }))
  /** chatId -> run state, fed by run events. */
  const runs = new Map<string, RunState>()
  const firing = new Set<string>()
  /** chatId -> task id, for runs whose end feeds self-learning. */
  const learningRuns = new Map<string, string>()
  let timer: ReturnType<typeof setInterval> | undefined

  const plan = (task: ScheduledTask, after: number) => {
    const anchor = task.schedule.kind === 'every' ? task.createdAt + task.schedule.minutes * 60_000 : after
    task.nextRunAt = task.enabled ? nextOccurrence(task.schedule, after, anchor) : undefined
    if (task.enabled && task.nextRunAt === undefined) task.enabled = false
  }

  const record = (task: ScheduledTask, outcome: ScheduledTaskOutcome, error?: string) => {
    task.lastOutcome = outcome
    task.lastError = error
    if (outcome !== 'skipped-busy') task.lastRunAt = now()
    deps.log?.(`[scheduled] ${task.name}: ${outcome}${error ? ` (${error})` : ''}`)
  }

  async function fire(task: ScheduledTask, outcome: 'ran' | 'caught-up'): Promise<void> {
    if (firing.has(task.id)) return
    firing.add(task.id)
    try {
      if (task.chatId && runs.get(task.chatId)?.active) {
        record(task, 'skipped-busy')
        return
      }
      // Learning runs start fresh in a chat of their own; the notes carry what matters forward.
      if (task.learning || !task.chatId || !(await deps.chatExists(task.chatId))) task.chatId = await deps.createChat(task)
      runs.set(task.chatId, { active: true, usedMs: 0 })
      if (task.learning) learningRuns.set(task.chatId, task.id)
      await deps.send(task.chatId, buildRunPrompt(task))
      record(task, outcome)
    } catch (error) {
      if (task.chatId) runs.delete(task.chatId)
      record(task, 'failed', error instanceof Error ? error.message : String(error))
    } finally {
      firing.delete(task.id)
    }
  }

  async function tick(catchUp = false): Promise<void> {
    const at = now()
    const due = tasks.filter((t) => t.enabled && t.nextRunAt !== undefined && t.nextRunAt <= at)
    for (const task of due) {
      const missed = catchUp && at - (task.nextRunAt as number) > CATCH_UP_AFTER_MS
      if (task.schedule.kind === 'once') task.enabled = false
      plan(task, at)
      await fire(task, missed ? 'caught-up' : 'ran')
    }
    // Running-time cap: approval waits do not count.
    for (const [chatId, run] of runs) {
      if (!run.active || run.runningSince === undefined) continue
      if (run.usedMs + (at - run.runningSince) > SCHEDULED_RUN_MAX_MS) {
        deps.log?.(`[scheduled] stopping ${chatId}: 30-minute limit`)
        run.active = false
        void deps.cancel(chatId).catch(() => undefined)
      }
    }
    if (due.length) save()
  }

  return {
    start() {
      for (const task of tasks) if (task.enabled && task.nextRunAt === undefined) plan(task, now())
      void tick(true)
      timer = setInterval(() => void tick(), TICK_MS)
    },
    stop() {
      if (timer) clearInterval(timer)
    },
    tick,
    list,
    /** Run status for a chat (only task chats are tracked). */
    onRun(event: { sessionId: string; status: string }) {
      const run = runs.get(event.sessionId)
      if (!run) return
      const at = now()
      if (run.runningSince !== undefined) run.usedMs += at - run.runningSince
      run.runningSince = event.status === 'running' ? at : undefined
      run.active = event.status === 'running' || event.status === 'waiting'
      const taskId = learningRuns.get(event.sessionId)
      const task = taskId ? tasks.find((t) => t.id === taskId) : undefined
      if (!run.active && task && deps.onRunFinished) {
        learningRuns.delete(event.sessionId)
        void deps
          .onRunFinished(task, event.sessionId, event.status)
          .then(save)
          .catch((error) => deps.log?.(`[scheduled] learning failed for ${task.name}: ${String(error)}`))
      }
    },
    /** Forget what a task has learned. */
    clearNotes(id: string): ScheduledTask {
      const task = tasks.find((t) => t.id === id)
      if (!task) throw new Error(`No scheduled task ${id}`)
      task.notes = []
      task.lastResult = undefined
      task.lastStats = undefined
      task.runCount = 0
      task.learningLog = []
      save()
      return { ...task }
    },
    save(input: ScheduledTaskInput, id?: string): ScheduledTask {
      const parsed = ScheduledTaskInputSchema.parse(input)
      const existing = id ? tasks.find((t) => t.id === id) : undefined
      if (id && !existing) throw new Error(`No scheduled task ${id}`)
      const task: ScheduledTask = existing
        ? Object.assign(existing, parsed, { enabled: parsed.enabled ?? existing.enabled })
        : { ...parsed, id: randomUUID(), enabled: parsed.enabled ?? true, createdAt: now() }
      if (!existing) tasks.push(task)
      plan(task, now())
      save()
      return { ...task }
    },
    setEnabled(id: string, enabled: boolean): ScheduledTask {
      const task = tasks.find((t) => t.id === id)
      if (!task) throw new Error(`No scheduled task ${id}`)
      task.enabled = enabled
      plan(task, now())
      save()
      return { ...task }
    },
    remove(id: string): boolean {
      const before = tasks.length
      tasks = tasks.filter((t) => t.id !== id)
      if (tasks.length !== before) save()
      return tasks.length !== before
    },
    async runNow(id: string): Promise<ScheduledTask> {
      const task = tasks.find((t) => t.id === id)
      if (!task) throw new Error(`No scheduled task ${id}`)
      await fire(task, 'ran')
      save()
      return { ...task }
    },
  }
}

export type TaskScheduler = ReturnType<typeof createTaskScheduler>
