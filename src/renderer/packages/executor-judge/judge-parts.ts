/**
 * Executor-Judge Phase 2: message content-part persistence helper.
 *
 * Upserts one `executor-judge` part on an assistant message, keyed by runId,
 * so progress updates replace the card in place instead of stacking cards.
 * Shared by the local-API judge handler and the automatic review trigger so
 * both write byte-identical parts.
 */

import type { MessageContentParts } from '@shared/types'
import { rendererApplication } from '@/app/renderer-application'
import type { JudgePartUpdate } from './judge-session'

export type ExecutorJudgePart = Extract<MessageContentParts[number], { type: 'executor-judge' }>

export function buildExecutorJudgePart(update: JudgePartUpdate): ExecutorJudgePart {
  return {
    type: 'executor-judge',
    runId: update.runId,
    mode: update.mode,
    status: update.status,
    cycle: update.cycle,
    maxCycles: update.maxCycles,
    ...(update.issues ? { issues: update.issues } : {}),
    ...(update.notes?.length ? { notes: update.notes } : {}),
    ...(update.summary ? { summary: update.summary } : {}),
    ...(update.evidence?.length ? { evidence: update.evidence } : {}),
    ...(update.error ? { error: update.error } : {}),
    ...(update.judgeModel ? { judgeModel: update.judgeModel } : {}),
    ...(update.judgeReasoningEffort ? { judgeReasoningEffort: update.judgeReasoningEffort } : {}),
    ...(update.executorUsage ? { executorUsage: update.executorUsage } : {}),
    ...(update.judgeUsage ? { judgeUsage: update.judgeUsage } : {}),
    ...(update.executorTiming ? { executorTiming: update.executorTiming } : {}),
    ...(update.judgeTiming ? { judgeTiming: update.judgeTiming } : {}),
  }
}

export async function upsertExecutorJudgePart(
  sessionId: string,
  messageId: string,
  update: JudgePartUpdate
): Promise<void> {
  const part = buildExecutorJudgePart(update)
  await rendererApplication.sessions.updateMessage(sessionId, messageId, (current) => {
    if (!current) throw new Error('Message not found')
    const parts = current.contentParts ?? []
    const existing = parts.findIndex(
      (item) => item.type === 'executor-judge' && item.runId === update.runId
    )
    if (existing >= 0) {
      const next = [...parts]
      next[existing] = part
      return { ...current, contentParts: next }
    }
    return { ...current, contentParts: [...parts, part] }
  })
}