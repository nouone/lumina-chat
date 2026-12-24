/** Phase 2 scheduled tasks: shapes and schedule math shared by main, the tool and the settings page. */
import { z } from 'zod'

export const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), at: z.number().int().positive() }),
  z.object({ kind: z.literal('every'), minutes: z.number().int().min(5).max(60 * 24 * 31) }),
  z.object({
    kind: z.literal('daily'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    /** 0 = Sunday ... 6 = Saturday; empty or missing means every day. */
    days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  }),
])
export type Schedule = z.infer<typeof ScheduleSchema>

export type ScheduledTaskOutcome = 'ran' | 'caught-up' | 'skipped-busy' | 'failed'

export const ScheduledTaskInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000),
  schedule: ScheduleSchema,
  copilotId: z.string().max(256).optional(),
  provider: z.string().max(256).optional(),
  modelId: z.string().max(512).optional(),
  enabled: z.boolean().optional(),
  /** Self-learning: each run starts fresh in its own chat, reads the task notes, and a Judge-checked reflection keeps them sharp. */
  learning: z.boolean().optional(),
})
export type ScheduledTaskInput = z.infer<typeof ScheduledTaskInputSchema>

export interface ScheduledTask extends ScheduledTaskInput {
  id: string
  enabled: boolean
  createdAt: number
  /** The task's own chat, made on the first run. */
  chatId?: string
  nextRunAt?: number
  lastRunAt?: number
  lastOutcome?: ScheduledTaskOutcome
  lastError?: string
  /** Self-learning state (only when `learning` is on). */
  notes?: TaskNote[]
  /** The finished runs counted so far, for the first-runs trigger. */
  runCount?: number
  lastStats?: TaskRunStats
  /** The last run's answer, trimmed: the handoff the next run reads instead of the chat history. */
  lastResult?: string
  /** Newest first, short lines such as "kept: put today's date in queries (−18 steps)". */
  learningLog?: string[]
}

/** One learned note. A `trial` note is kept only if the next run's Judge check says it helped. */
export interface TaskNote {
  text: string
  status: 'trial' | 'kept'
  addedAt: number
}

export interface TaskRunStats {
  ok: boolean
  steps: number
  errors: number
  durationMs: number
}

export const TASK_NOTES_MAX = 10

/** Running time a scheduled run may use (approval waits excluded). */
export const SCHEDULED_RUN_MAX_MS = 30 * 60_000

/** The first occurrence strictly after `after`, or undefined when a once-task is past. */
export function nextOccurrence(schedule: Schedule, after: number, anchor = after): number | undefined {
  switch (schedule.kind) {
    case 'once':
      return schedule.at > after ? schedule.at : undefined
    case 'every': {
      const step = schedule.minutes * 60_000
      if (anchor > after) return anchor
      return anchor + (Math.floor((after - anchor) / step) + 1) * step
    }
    case 'daily': {
      const [h, m] = schedule.time.split(':').map(Number)
      const days = schedule.days?.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6]
      const day = new Date(after)
      for (let i = 0; i < 8; i += 1) {
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i, h, m, 0, 0)
        if (candidate.getTime() > after && days.includes(candidate.getDay())) return candidate.getTime()
      }
      return undefined
    }
  }
}

/** Plain-English schedule for lists and tool results. */
export function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'once':
      return `once at ${new Date(schedule.at).toLocaleString()}`
    case 'every':
      return schedule.minutes % 60 === 0
        ? `every ${schedule.minutes / 60} hour${schedule.minutes === 60 ? '' : 's'}`
        : `every ${schedule.minutes} minutes`
    case 'daily': {
      const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      const days = schedule.days?.length && schedule.days.length < 7 ? ` on ${schedule.days.map((d) => names[d]).join(', ')}` : ''
      return `daily at ${schedule.time}${days}`
    }
  }
}

/** IPC channels for the settings page. */
export const SCHEDULED_TASK_CHANNELS = {
  list: 'scheduled-tasks:list',
  save: 'scheduled-tasks:save',
  remove: 'scheduled-tasks:remove',
  runNow: 'scheduled-tasks:run-now',
  clearNotes: 'scheduled-tasks:clear-notes',
  changed: 'scheduled-tasks:changed',
} as const
