import { withSessionGenerationLock } from '@chatbox/core/generation'
import type { Message } from '@shared/types'
import { rendererApplication } from '@/app/renderer-application'
import { currentGenerationService } from '@/adapters/CurrentGenerationService'
import { continuationProposal, type BudgetExtension } from '@/storage/RunBudget'
import { hasUnsettledToolExecution, type Run } from '@/storage/RunLedger'
import { initializeRunLedger, runHistoryEnabled } from './run-history'

// Resuming an interrupted run accepts a request that was cut off (it is already charged at its
// estimate); extending a budget does not, because the true spend of that request is unknown.
export async function findSafeRunReply(run: Run, options: { allowInterruptedInference?: boolean } = {}): Promise<Message | undefined> {
  if (!run.replyId || hasUnsettledToolExecution(run) ||
    run.inference?.some((request) => !request.charged || (request.source === 'interrupted' && !options.allowInterruptedInference))) return
  const page = await rendererApplication.sessions.readSessionTranscriptWindow({
    sessionId: run.sessionId, limit: 1, maxBytes: 2 * 1024 * 1024, origin: 'tail',
  })
  const reply = page?.messages.at(-1)?.message
  if (reply?.id !== run.replyId || reply.role !== 'assistant' || reply.generating) return
  if (reply.contentParts.some((part) => part.type === 'tool-call' && part.state !== 'result' && part.state !== 'error')) return
  return reply
}

export async function continueBudgetedRun(run: Run, extension: BudgetExtension): Promise<boolean> {
  if (!runHistoryEnabled) return false
  return withSessionGenerationLock(run.sessionId, async () => {
    const ledger = await initializeRunLedger()
    const current = await ledger.get(run.id)
    if (!current || current.status !== 'budget-exhausted' || !continuationProposal(current.limits, current.budgetStop)) return false
    const reply = await findSafeRunReply(current)
    if (!reply || !(await ledger.extendBudget(run.id, extension, crypto.randomUUID()))) return false
    try {
      const resumable = {
        ...reply, finishReason: undefined, error: undefined, errorCode: undefined, errorExtra: undefined,
      }
      // Generation rebuilds its prompt from the persisted transcript and omits failed replies.
      await rendererApplication.sessions.updateMessage(run.sessionId, reply.id, resumable)
      await currentGenerationService.orchestrate(run.sessionId, { ...resumable, generating: true }, {
        operationType: 'regenerate', appendToMessage: true, skipAgentModeSuggestion: true,
      })
    } finally {
      await ledger.interruptIfRunning(run.id)
    }
    return true
  })
}
