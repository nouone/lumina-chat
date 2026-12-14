import { withSessionGenerationLock } from '@chatbox/core/generation'
import { isApprovalPauseReason } from '@chatbox/core/message-approval'
import { budgetStopText } from '@/storage/RunBudget'
import type { BlockedBrowserRequest } from '@shared/browser-origin'
import type { Message } from '@shared/types'
import platform from '@/platform'
import { createRunLedger, hasUnsettledToolExecution, type Run } from '@/storage/RunLedger'
import { startRunTraySync } from './run-tray-sync'

export const runHistoryEnabled = import.meta.env.VITE_RUN_HISTORY === '1' && platform.type === 'desktop'

let ledger: ReturnType<typeof createRunLedger> | undefined
let ready: Promise<void> | undefined

export function getRunLedger() {
  return ledger ??= createRunLedger(indexedDB)
}

export async function initializeRunLedger() {
  const store = getRunLedger()
  // The desktop has a single primary renderer. A running row from a previous
  // renderer cannot still be streaming. Persisted approval pauses can continue.
  ready ??= store.list().then(async (runs) => {
    // Started before recovery so the runs it stops are announced; `runs` is the state before it.
    if (runHistoryEnabled) startRunTraySync(store, runs)
    for (const run of runs) {
      if (hasUnsettledToolExecution(run)) await store.recoverToolOutcomes(run.id)
      for (const request of run.inference ?? []) {
        if (!request.charged) await store.reconcileInference(run.id, request.id, {}, true)
      }
      if (run.status === 'running') {
        await store.checkBudget(run.id)
        await store.interruptIfRunning(run.id)
      }
      // A crash can leave the interrupted reply saved as generating, so the banner never shows.
      if (run.replyId && (run.status === 'running' || run.status === 'interrupted')) await clearReplyGenerating(run)
    }
    if (runHistoryEnabled) monitorApprovalExpiry(store)
  })
  await ready
  return store
}

function monitorApprovalExpiry(store: ReturnType<typeof createRunLedger>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let scanning = false
  let rescan = false
  const recovered = new Set<string>()

  async function scan() {
    if (scanning) {
      rescan = true
      return
    }
    scanning = true
    if (timer !== undefined) clearTimeout(timer)
    try {
      let next = Infinity
      for (const run of await store.list()) {
        if (run.status === 'expired' && !recovered.has(run.id)) {
          await clearExpiredApproval(run)
          recovered.add(run.id)
        }
        if (run.status !== 'waiting' || run.approvalExpiresAt === undefined) continue
        if (run.approvalExpiresAt <= Date.now()) {
          const decision = await store.checkBudget(run.id)
          if (!decision.allowed && decision.reason === 'approvalExpired') {
            await clearExpiredApproval(run)
            recovered.add(run.id)
          }
        } else {
          next = Math.min(next, run.approvalExpiresAt)
        }
      }
      if (Number.isFinite(next)) timer = setTimeout(schedule, Math.max(0, next - Date.now()))
    } finally {
      scanning = false
      if (rescan) {
        rescan = false
        schedule()
      }
    }
  }

  function schedule() {
    void scan().catch((error) => console.error('Failed to reconcile expired run approval', error))
  }
  store.subscribeApprovalChanges(schedule)
  schedule()
}

/** Clears a stale generating flag on an interrupted run's reply, the same way Message.tsx handleStop does. */
async function clearReplyGenerating(run: Run): Promise<void> {
  if (!run.replyId) return
  const { rendererApplication } = await import('@/app/renderer-application')
  const { modifyMessage } = await import('@/stores/session/messages')
  const result = await rendererApplication.sessions.readSessionMessages({ sessionId: run.sessionId, messageIds: [run.replyId] })
  const message = result?.messages.find((candidate) => candidate.id === run.replyId)
  if (!message || !message.generating) return
  await modifyMessage(run.sessionId, { ...message, generating: false }, true)
}

async function clearExpiredApproval(run: Run, reason = budgetStopText.approvalExpired): Promise<void> {
  const replyId = run.replyId
  if (!replyId) return
  const { rendererApplication } = await import('@/app/renderer-application')
  const { cancelTrackedJudgeReview } = await import('@/packages/executor-judge/judge-session')
  cancelTrackedJudgeReview(run.sessionId, replyId)
  await withSessionGenerationLock(run.sessionId, async () => {
    const result = await rendererApplication.sessions.readSessionMessages({ sessionId: run.sessionId, messageIds: [replyId] })
    if (result?.messages.length) await rendererApplication.sessions.updateMessage(run.sessionId, replyId, (message) => {
      if (!message) throw new Error('The run reply is unavailable.')
      if (message.generating || !message.contentParts.some((part) => part.type === 'tool-call' && part.state === 'paused')) return message
      return {
        ...message,
        finishReason: 'canceled',
        contentParts: message.contentParts.map((part) => part.type === 'tool-call' && part.state === 'paused'
          ? { ...part, state: 'error' as const, pauseReason: undefined, result: { error: reason } }
          : part),
      }
    })
    rendererApplication.generationRuntime.clear(run.sessionId, replyId)
    await platform.builtInBrowser?.forSession(run.sessionId).endRun?.(run.id)
  })
  const [{ wakeQueuedUserMessages }, { wakeBackgroundTaskFollowUps }] = await Promise.all([
    import('@/stores/session/message-queue'), import('@/packages/chatbox-cli/background-follow-up'),
  ])
  wakeQueuedUserMessages(run.sessionId)
  wakeBackgroundTaskFollowUps(run.sessionId)
}

export async function cancelTrackedRun(run: Run): Promise<void> {
  const store = await initializeRunLedger()
  const current = await store.get(run.id)
  if (!current?.replyId || (current.status !== 'running' && current.status !== 'waiting')) return
  await store.setStatus(run.id, 'canceled')
  const { stopMessageGeneration } = await import('@/stores/session/generation-cancellation')
  try {
    await stopMessageGeneration(current.sessionId, current.replyId)
  } finally {
    await clearExpiredApproval(current, 'The run was canceled.')
  }
}

/**
 * Quit guard, "Stop and quit": marks every running run Interrupted, stops its generation and
 * settles what was cut off, the same way startup recovery would. A failure on one run does not
 * stop the others; startup recovery covers anything left unsettled.
 */
export async function stopRunsForQuit(): Promise<number> {
  const store = await initializeRunLedger()
  const running = (await store.list()).filter(({ status }) => status === 'running')
  for (const run of running) {
    try {
      await store.interruptIfRunning(run.id)
      if (run.replyId) {
        const { stopMessageGeneration } = await import('@/stores/session/generation-cancellation')
        await stopMessageGeneration(run.sessionId, run.replyId)
      }
    } catch (error) {
      console.error('Failed to stop a run for quit', error)
    }
    try {
      const current = (await store.get(run.id)) ?? run
      if (hasUnsettledToolExecution(current)) await store.recoverToolOutcomes(run.id)
      for (const request of current.inference ?? []) {
        if (!request.charged) await store.reconcileInference(run.id, request.id, {}, true)
      }
      await clearReplyGenerating(current)
    } catch (error) {
      console.error('Failed to settle a stopped run', error)
    }
  }
  return running.length
}

export async function recordBlockedBrowserRequest(event: BlockedBrowserRequest) {
  if (!runHistoryEnabled) return
  const store = await initializeRunLedger()
  await store.recordBlockedRequest(event)
}

export async function observeRunReply(sessionId: string, message: Message) {
  if (!runHistoryEnabled) return
  const store = await initializeRunLedger()
  if (message.generating) {
    await store.setStatus([sessionId, message.id], 'running')
    return
  }
  const status = message.finishReason === 'canceled'
    ? 'canceled'
    : message.error || message.errorCode !== undefined || message.finishReason === 'error'
      ? 'failed'
      : message.finishReason === 'tool-call-paused'
        ? 'waiting'
        : 'completed'
  const awaitingApproval = status === 'waiting' && message.contentParts.some((part) =>
    part.type === 'tool-call' && part.state === 'paused' && isApprovalPauseReason(part.pauseReason))
  await store.setStatus([sessionId, message.id], status, message.usage, awaitingApproval)
  if (status !== 'waiting') {
    const run = (await store.list()).find((candidate) => candidate.sessionId === sessionId && candidate.replyId === message.id)
    if (run) await platform.builtInBrowser?.forSession(sessionId).endRun?.(run.id)
  }
}
