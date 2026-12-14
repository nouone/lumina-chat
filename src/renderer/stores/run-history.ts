import type { BlockedBrowserRequest } from '@shared/browser-origin'
import type { Message } from '@shared/types'
import platform from '@/platform'
import { createRunLedger } from '@/storage/RunLedger'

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
    await Promise.all(runs.filter((run) => run.status === 'running').map((run) => store.setStatus(run.id, 'interrupted')))
  })
  await ready
  return store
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
  await store.setStatus([sessionId, message.id], status, message.usage)
  if (status !== 'waiting') {
    const run = (await store.list()).find((candidate) => candidate.sessionId === sessionId && candidate.replyId === message.id)
    if (run) await platform.builtInBrowser?.forSession(sessionId).endRun?.(run.id)
  }
}
