/** Run states the main process needs for the tray, the quit guard and notifications. */

export type RunStopKind = 'interrupted' | 'outcome-unknown' | 'budget-stopped'
export type RunQuitChoice = 'keep' | 'stop'

export interface RunSummary {
  /** Runs doing work now. The quit guard counts these. */
  running: number
  /** Runs paused for the user's approval. */
  waiting: number
}

export interface RunStopNotice {
  runId: string
  sessionId: string
  kind: RunStopKind
}

export interface RunOpenRequest {
  runId: string
  sessionId: string
}

const stopKinds: readonly string[] = ['interrupted', 'outcome-unknown', 'budget-stopped'] satisfies RunStopKind[]
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function parseRunSummary(value: unknown): RunSummary | undefined {
  if (typeof value !== 'object' || value === null) return
  const { running, waiting } = value as Record<string, unknown>
  return count(running) && count(waiting) ? { running, waiting } : undefined
}

export function parseRunStopNotice(value: unknown): RunStopNotice | undefined {
  if (typeof value !== 'object' || value === null) return
  const { runId, sessionId, kind } = value as Record<string, unknown>
  if (typeof runId !== 'string' || typeof sessionId !== 'string' || !runId || !sessionId) return
  return typeof kind === 'string' && stopKinds.includes(kind) ? { runId, sessionId, kind: kind as RunStopKind } : undefined
}

export function parseRunQuitChoice(value: unknown): RunQuitChoice | undefined {
  return value === 'keep' || value === 'stop' ? value : undefined
}

export function formatRunTooltip(summary: RunSummary, name = 'Lumina Chat'): string {
  const parts = [
    summary.running > 0 ? `${summary.running} running` : '',
    summary.waiting > 0 ? `${summary.waiting} waiting for approval` : '',
  ].filter(Boolean)
  return `${name} · ${parts.length > 0 ? parts.join(', ') : 'idle'}`
}

export function runStopNotificationBody(kind: RunStopKind): string {
  switch (kind) {
    case 'outcome-unknown':
      return 'A run needs a look: outcome unknown. Open the chat to review it.'
    case 'interrupted':
      return 'A run was interrupted. Open the chat to resume it or leave it as is.'
    case 'budget-stopped':
      return 'A run stopped at its budget limit. Open the chat to continue or leave it stopped.'
  }
}
