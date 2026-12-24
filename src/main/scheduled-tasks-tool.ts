/** Phase 2: the `scheduled_tasks` tool, on the main host in both modes. */
import type { ToolSet } from 'ai'
import {
  describeSchedule,
  type Schedule,
  type ScheduledTask,
  type ScheduledTaskInput,
} from '@shared/scheduled-tasks'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { TaskScheduler } from './scheduled-tasks'

export const SCHEDULED_TASKS_TOOL_NAME = 'scheduled_tasks'
/** Actions that store a prompt to run later; they ask first outside Full access. */
export const SCHEDULED_TASK_WRITE_ACTIONS = ['create', 'update'] as const

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

interface ToolInput {
  action: 'list' | 'create' | 'update' | 'delete' | 'pause' | 'resume' | 'run_now'
  id?: string
  name?: string
  prompt?: string
  assistant?: string
  learning?: boolean
  schedule?: { kind: 'once' | 'every' | 'daily'; at?: string; in_minutes?: number; minutes?: number; time?: string; days?: string[] }
}

function toSchedule(raw: NonNullable<ToolInput['schedule']>, now: number): Schedule {
  if (raw.kind === 'once') {
    const at = raw.in_minutes !== undefined ? now + raw.in_minutes * 60_000 : raw.at ? Date.parse(raw.at) : NaN
    if (!Number.isFinite(at)) throw new Error('once needs `at` (local date and time, e.g. 2026-12-24T07:30) or `in_minutes`.')
    if (at <= now) throw new Error('That time has already passed.')
    return { kind: 'once', at }
  }
  if (raw.kind === 'every') return { kind: 'every', minutes: Math.round(raw.minutes ?? 0) }
  const days = (raw.days ?? []).map((day) => DAY_NAMES.indexOf(day.slice(0, 3).toLowerCase()))
  if (days.some((day) => day < 0)) throw new Error('days must be weekday names like mon, tue.')
  return { kind: 'daily', time: raw.time ?? '', ...(days.length ? { days } : {}) }
}

function summary(task: ScheduledTask) {
  return {
    id: task.id,
    name: task.name,
    schedule: describeSchedule(task.schedule),
    enabled: task.enabled,
    nextRun: task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : null,
    lastRun: task.lastRunAt ? `${new Date(task.lastRunAt).toLocaleString()} (${task.lastOutcome})` : null,
    ...(task.lastError ? { lastError: task.lastError } : {}),
    prompt: task.prompt,
    ...(task.learning ? { learning: true, notes: (task.notes ?? []).map((n) => n.text) } : {}),
  }
}

export function createScheduledTasksToolSet(
  scheduler: TaskScheduler,
  assistants: () => Promise<Array<{ id: string; name: string }>>,
  now: () => number = Date.now
): { tools: ToolSet } {
  const resolveAssistant = async (value: string | undefined): Promise<string | undefined> => {
    if (!value?.trim()) return undefined
    const list = await assistants()
    const wanted = value.trim().toLowerCase()
    const match = list.find((a) => a.id === value) ?? list.find((a) => a.name.toLowerCase() === wanted)
    if (!match) throw new Error(`No saved Assistant named "${value}". Saved: ${list.map((a) => a.name).join(', ') || 'none'}.`)
    return match.id
  }
  const find = (id: string | undefined) => {
    const task = scheduler.list().find((t) => t.id === id)
    if (!task) throw new Error('Unknown task id; call list first.')
    return task
  }
  const tool: ToolSet[string] = {
    description: [
      'Create and manage scheduled tasks: a prompt Lumina sends on a schedule into the task\'s own chat, even while the user is away.',
      'Each run starts with no memory of this conversation, so the prompt must be complete and self-contained.',
      'Results show in that chat; the user gets a notification on the desktop and phone.',
      'Schedules: once (at: local date-time like 2026-12-24T07:30, or in_minutes), every (minutes, at least 5), daily (time HH:MM 24h, optional days like ["mon","fri"]).',
      'Optional assistant: the name of a saved Assistant to run as. Use list to see tasks and ids.',
    ].join(' '),
    inputSchema: validatedToolSchema({
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'pause', 'resume', 'run_now'] },
        id: { type: 'string', description: 'update/delete/pause/resume/run_now: the task id from list.' },
        name: { type: 'string', description: 'create/update: short task name.' },
        prompt: { type: 'string', description: 'create/update: the complete self-contained instruction to run.' },
        assistant: { type: 'string', description: 'create/update: saved Assistant name (optional).' },
        learning: { type: 'boolean', description: 'create/update: self-learning on or off (optional; off by default).' },
        schedule: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['once', 'every', 'daily'] },
            at: { type: 'string' },
            in_minutes: { type: 'number', minimum: 1 },
            minutes: { type: 'integer', minimum: 5 },
            time: { type: 'string' },
            days: { type: 'array', items: { type: 'string' } },
          },
          required: ['kind'],
          additionalProperties: false,
        },
      },
      required: ['action'],
      additionalProperties: false,
    }),
    execute: async (raw) => {
      const input = raw as ToolInput
      try {
        switch (input.action) {
          case 'list':
            return { now: new Date(now()).toLocaleString(), tasks: scheduler.list().map(summary) }
          case 'create': {
            if (!input.name || !input.prompt || !input.schedule) throw new Error('create needs name, prompt and schedule.')
            const task: ScheduledTaskInput = {
              name: input.name,
              prompt: input.prompt,
              schedule: toSchedule(input.schedule, now()),
              ...(input.assistant ? { copilotId: await resolveAssistant(input.assistant) } : {}),
              ...(input.learning !== undefined ? { learning: input.learning } : {}),
            }
            return { created: summary(scheduler.save(task)) }
          }
          case 'update': {
            const current = find(input.id)
            const task: ScheduledTaskInput = {
              name: input.name ?? current.name,
              prompt: input.prompt ?? current.prompt,
              schedule: input.schedule ? toSchedule(input.schedule, now()) : current.schedule,
              copilotId: input.assistant !== undefined ? await resolveAssistant(input.assistant) : current.copilotId,
              provider: current.provider,
              modelId: current.modelId,
              enabled: current.enabled,
              learning: input.learning ?? current.learning,
            }
            return { updated: summary(scheduler.save(task, current.id)) }
          }
          case 'delete':
            find(input.id)
            return { deleted: scheduler.remove(input.id as string) }
          case 'pause':
          case 'resume':
            find(input.id)
            return { task: summary(scheduler.setEnabled(input.id as string, input.action === 'resume')) }
          case 'run_now':
            find(input.id)
            return { task: summary(await scheduler.runNow(input.id as string)) }
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
      return { error: 'Unknown action' }
    },
  }
  return { tools: { [SCHEDULED_TASKS_TOOL_NAME]: tool } }
}
