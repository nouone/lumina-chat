import { withSessionGenerationLock } from '@chatbox/core/generation'
import { rendererApplication } from '@/app/renderer-application'
import { currentGenerationService } from '@/adapters/CurrentGenerationService'
import { canResumeInterrupted, type Run } from '@/storage/RunLedger'
import { findSafeRunReply } from './continue-budgeted-run'
import { initializeRunLedger, runHistoryEnabled } from './run-history'

/** Whether the interrupted run has a settled reply it can continue; the banner shows only when so. */
export async function canResumeInterruptedRun(run: Run): Promise<boolean> {
  return canResumeInterrupted(run) && Boolean(await findSafeRunReply(run, { allowInterruptedInference: true }))
}

/**
 * Starts a new attempt on the same reply. Tools that already finished are not run again: their
 * results are in the reply, and a call without a settled outcome blocks resume in the ledger.
 */
export async function resumeInterruptedRun(run: Run): Promise<boolean> {
  if (!runHistoryEnabled) return false
  return withSessionGenerationLock(run.sessionId, async () => {
    const ledger = await initializeRunLedger()
    const current = await ledger.get(run.id)
    if (!current?.replyId || !canResumeInterrupted(current)) return false
    const reply = await findSafeRunReply(current, { allowInterruptedInference: true })
    if (!reply || !(await ledger.resumeRun([current.sessionId, current.replyId])).allowed) return false
    try {
      const resumable = {
        ...reply, finishReason: undefined, error: undefined, errorCode: undefined, errorExtra: undefined,
      }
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
