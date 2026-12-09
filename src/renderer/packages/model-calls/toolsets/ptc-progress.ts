/**
 * Live progress of a running `run_program` (PTC) execution, keyed by the outer
 * tool-call id the generation stream assigned to it.
 *
 * Observation only: the PTC runtime records every bridged operation here while
 * the program runs, and the transcript subscribes to show the count on the
 * running (or approval-paused) step. Nothing reads this state to decide what
 * executes: calls are never gated, reordered, retried or cancelled because of
 * anything recorded here.
 *
 * An execution paused at an approval boundary KEEPS its entry so the approval
 * card can name how far the program got; the entry is dropped when the
 * execution reaches a terminal state.
 */

export interface PtcProgress {
  /** Bridged operations dispatched so far, including any still in flight. */
  operations: number
  /** Tool name of the most recently dispatched operation. */
  lastTool: string
  /** When the first operation was dispatched (Date.now()). */
  startedAt: number
}

const progressByKey = new Map<string, PtcProgress>()
const listenersByKey = new Map<string, Set<() => void>>()

/** Record one bridged operation dispatched under the given outer tool call. */
export function recordPtcOperation(outerToolCallId: string, tool: string): void {
  const existing = progressByKey.get(outerToolCallId)
  progressByKey.set(
    outerToolCallId,
    existing
      ? { ...existing, operations: existing.operations + 1, lastTool: tool }
      : { operations: 1, lastTool: tool, startedAt: Date.now() }
  )
  notify(outerToolCallId)
}

/** The progress recorded for an execution, or undefined once it never ran or was cleared. */
export function getPtcProgress(outerToolCallId: string): PtcProgress | undefined {
  return progressByKey.get(outerToolCallId)
}

/** Forget an execution's progress once it reaches a terminal state. */
export function clearPtcProgress(outerToolCallId: string): void {
  if (!progressByKey.delete(outerToolCallId)) return
  notify(outerToolCallId)
}

/** Subscribe to progress changes for one execution; the unsubscribe removes the listener. */
export function subscribePtcProgress(outerToolCallId: string, listener: () => void): () => void {
  let set = listenersByKey.get(outerToolCallId)
  if (!set) {
    set = new Set()
    listenersByKey.set(outerToolCallId, set)
  }
  set.add(listener)
  return () => {
    const current = listenersByKey.get(outerToolCallId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersByKey.delete(outerToolCallId)
  }
}

function notify(outerToolCallId: string): void {
  const set = listenersByKey.get(outerToolCallId)
  if (!set) return
  for (const listener of [...set]) listener()
}
