/**
 * Self-learning for scheduled tasks (Phase 3, toggle per task).
 *
 * Each run starts fresh in its own chat and reads only the task's notes plus a short handoff
 * from the previous run, so the context stays the same size on day 1 and day 300.
 * After a run that had something to learn from, the Executor asks itself what to do better
 * and proposes one note change; the Judge accepts or rejects it. An accepted note is on trial
 * until the next run: the Judge compares the two runs and the note is kept only if the result
 * was as good or better with no more effort. Notes are advice text only.
 */
import type { Message } from '@shared/types'
import { TASK_NOTES_MAX, type ScheduledTask, type TaskNote, type TaskRunStats } from '@shared/scheduled-tasks'

/** One model call: the Executor reflects, the Judge decides. Returns the model's text. */
export type LearningComplete = (role: 'executor' | 'judge', system: string, user: string) => Promise<string>

const HANDOFF_MAX = 1500
const LOG_MAX = 20
/** Notes may only advise how to do the task, never change what the agent is allowed to do. */
const POLICY_WORDS = /\b(approv\w*|permission\w*|full access|sandbox|budget\w*|settings?)\b/i

/** The message a run sends: the task prompt, plus its notes and the last handoff when learning is on. */
export function buildRunPrompt(task: ScheduledTask): string {
  if (!task.learning) return task.prompt
  const parts = [task.prompt]
  const notes = task.notes ?? []
  if (notes.length) {
    parts.push(`---\nNotes from earlier runs of this task. Follow them; they record what worked:\n${notes.map((n) => `- ${n.text}`).join('\n')}`)
  }
  if (task.lastResult) {
    parts.push(`---\nThe previous run's result, for continuity. Do not repeat what it already covered unless something changed:\n${task.lastResult}`)
  }
  return parts.join('\n\n')
}

/** Effort and outcome of a finished reply. */
export function statsFromReply(reply: Message | undefined, status: string): TaskRunStats {
  const calls = (reply?.contentParts ?? []).filter((part) => part.type === 'tool-call') as Array<{ state?: string }>
  return {
    ok: status === 'completed',
    steps: calls.length,
    errors: calls.filter((call) => call.state === 'error').length,
    durationMs: reply?.generationDuration ?? 0,
  }
}

/** Reflect only when there is something to learn from: a failure, errors, the first runs, or a run that got heavier. */
export function shouldReflect(task: ScheduledTask, stats: TaskRunStats): boolean {
  if (!stats.ok || stats.errors > 0) return true
  if ((task.runCount ?? 0) < 3) return true
  const previous = task.lastStats
  return Boolean(previous && stats.steps > previous.steps * 1.5 + 2)
}

/** The first JSON object in a model reply, or undefined. */
export function parseJsonReply(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const describe = (stats: TaskRunStats | undefined) =>
  stats
    ? `${stats.ok ? 'completed' : 'did not complete'}, ${stats.steps} tool steps, ${stats.errors} errors, ${Math.round(stats.durationMs / 1000)}s`
    : 'no record'

const log = (task: ScheduledTask, line: string) => {
  task.learningLog = [line, ...(task.learningLog ?? [])].slice(0, LOG_MAX)
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/**
 * Learns from one finished run and updates the task in place (the caller saves it).
 * `answer` is the run's final text; `stats` its effort and outcome.
 */
export async function learnFromRun(task: ScheduledTask, stats: TaskRunStats, answer: string, complete: LearningComplete): Promise<void> {
  const previous = task.lastStats
  const notes: TaskNote[] = [...(task.notes ?? [])]

  // 1. A note on trial: did this run, the first with it, do as well or better with no more effort?
  const trial = notes.find((note) => note.status === 'trial')
  if (trial) {
    const verdict = parseJsonReply(
      await complete(
        'judge',
        'You judge whether a note an agent added to a recurring task improved it. Better means the result is as good or better and the effort is the same or lower. Reply with JSON only: {"keep": true|false, "reason": "..."}',
        `Task: ${task.prompt}\n\nNote on trial: ${trial.text}\n\nRun before the note: ${describe(previous)}\nRun with the note: ${describe(stats)}\n\nResult with the note:\n${clip(answer, 4000)}`
      ).catch(() => '')
    )
    const steps = previous ? stats.steps - previous.steps : 0
    const delta = steps ? ` (${steps > 0 ? '+' : '−'}${Math.abs(steps)} steps)` : ''
    if (verdict?.keep === true) {
      trial.status = 'kept'
      log(task, `kept: ${trial.text}${delta}`)
    } else if (verdict?.keep === false) {
      notes.splice(notes.indexOf(trial), 1)
      log(task, `dropped: ${trial.text}${delta}`)
    }
    // No verdict (Judge unavailable): leave it on trial for the next run.
  }

  // 2. Reflect when there is something to learn from, one change at a time.
  if (shouldReflect(task, stats) && !notes.some((note) => note.status === 'trial')) {
    const proposal = parseJsonReply(
      await complete(
        'executor',
        'You run a recurring task and review your own last run to do the next one better with less work: fewer searches, fewer pages, no repeated dead ends. Propose at most one change to your notes. A note is a short, concrete instruction for next time (what worked, what to skip). Never touch approvals, permissions or settings. Reply with JSON only: {"change": "add"|"replace"|"remove"|"none", "index": <number for replace/remove>, "note": "...", "reason": "..."}',
        `Task: ${task.prompt}\n\nCurrent notes:\n${notes.map((n, i) => `${i}. ${n.text}`).join('\n') || '(none)'}\n\nThis run: ${describe(stats)}\nPrevious run: ${describe(previous)}\n\nThis run's result:\n${clip(answer, 4000)}\n\nWhat should you do differently next time?`
      ).catch(() => '')
    )
    const change = proposal?.change
    const text = typeof proposal?.note === 'string' ? proposal.note.trim().slice(0, 300) : ''
    const index = typeof proposal?.index === 'number' ? proposal.index : -1
    const valid =
      (change === 'add' && text) ||
      (change === 'replace' && text && notes[index]) ||
      (change === 'remove' && notes[index])
    if (valid && !(text && POLICY_WORDS.test(text))) {
      const target = change === 'add' ? text : change === 'replace' ? `${notes[index].text} → ${text}` : notes[index].text
      const vetted = parseJsonReply(
        await complete(
          'judge',
          'You check a change an agent wants to make to its notes for a recurring task. Accept only if it is specific, supported by the run, not already covered, and makes the next run better or leaner. Reject vague advice, one-off flukes, and anything about approvals, permissions or settings. Reply with JSON only: {"accept": true|false, "reason": "..."}',
          `Task: ${task.prompt}\n\nCurrent notes:\n${notes.map((n, i) => `${i}. ${n.text}`).join('\n') || '(none)'}\n\nProposed ${change}: ${target}\nAgent's reason: ${String(proposal?.reason ?? '')}\n\nRun: ${describe(stats)}\nResult:\n${clip(answer, 3000)}`
        ).catch(() => '')
      )
      if (vetted?.accept === true) {
        const at = Date.now()
        if (change === 'add') {
          if (notes.length >= TASK_NOTES_MAX) notes.shift()
          notes.push({ text, status: 'trial', addedAt: at })
          log(task, `trying: ${text}`)
        } else if (change === 'replace') {
          notes[index] = { text, status: 'trial', addedAt: at }
          log(task, `trying: ${text} (replaces a note)`)
        } else {
          log(task, `removed: ${notes[index].text}`)
          notes.splice(index, 1)
        }
      } else if (vetted?.accept === false) {
        log(task, `judge rejected: ${target}`)
      }
    }
  }

  task.notes = notes
  task.lastStats = stats
  task.runCount = (task.runCount ?? 0) + 1
  task.lastResult = answer ? clip(answer.trim(), HANDOFF_MAX) : task.lastResult
}
