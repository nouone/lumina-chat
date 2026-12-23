import type { BasicChatRunMirrorEvent } from '@shared/basic-chat-runs'
import { mainHostAuxiliaryEnabled } from '@/packages/host-auxiliary-generation'
import { initializeRunLedger, runHistoryEnabled } from '@/stores/run-history'
import { syncSessionAutoTitle } from '@/stores/session/naming'
import { markMainHostRun } from '@/stores/sessionActivityStore'
import { uiStore } from '@/stores/uiStore'

/**
 * Main-host run mirror. Host-driven turns (BasicChatRunService via
 * 'basic-chat:send') never pass through the renderer's message-submission
 * path, so no RunLedger row exists for them and the tool-admission gate
 * denies every tool with "This tool requires a tracked active run". This
 * listener recreates the same ledger rows the renderer path would create:
 * start + linkReply at admission, terminal status at completion.
 */
export function startBasicChatRunMirror(): void {
  const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!desktop?.onBasicChatRunMirror) return
  // The chat's knowledge-base binding lives in the window's ui store; main needs it to offer
  // the knowledge_base tool. Push it now and on every change.
  const pushKnowledgeBases = (map: unknown) => void desktop.invoke?.('basic-chat:knowledge-bases', map)?.catch?.(() => {})
  pushKnowledgeBases(uiStore.getState().sessionKnowledgeBaseMap)
  uiStore.subscribe((state, previous) => {
    if (state.sessionKnowledgeBaseMap !== previous.sessionKnowledgeBaseMap) pushKnowledgeBases(state.sessionKnowledgeBaseMap)
  })
  desktop.onBasicChatRunMirror((event) => {
    void applyMirrorEvent(event).catch(() => {})
    // Chat list spinner / unread dot for host-driven runs.
    markMainHostRun(event.sessionId, event.status)
    // The row's time label shows last activity: a finished run counts as activity.
    if (event.status !== 'running' && event.status !== 'waiting') {
      void import('@/stores/session/crud').then(({ touchSessionLastUsed }) => touchSessionLastUsed(event.sessionId))
    }
    // Auto-title defers while a reply is generating and waits for a settle
    // re-arm; host-driven runs never pass the renderer path that gave it.
    if (event.status !== 'running') void syncSessionAutoTitle(event.sessionId)
  })
}

async function applyMirrorEvent(event: BasicChatRunMirrorEvent): Promise<void> {
  if (!runHistoryEnabled || !mainHostAuxiliaryEnabled()) return
  const ledger = await initializeRunLedger()
  const key = JSON.stringify([event.sessionId, event.userMessageId])
  if (event.status === 'running') {
    const run = await ledger.start({
      sessionId: event.sessionId,
      userMessageId: event.userMessageId,
      origin: 'interactive',
    })
    // A resumed turn (after an approval) reuses the existing run: move it back
    // from 'waiting' to 'running' instead of leaving the waiting badge up.
    // A retried turn (Retry/regenerate) reopens the finished run and links the new reply,
    // so tool admission finds an active run for it.
    if (!run) {
      await ledger.reopen(key)
      await ledger.setStatus(key, 'running')
    }
    await ledger.linkReply(
      key,
      event.replyId,
      event.model ? { model: event.model, ...(event.provider ? { provider: event.provider } : {}) } : undefined
    )
    return
  }
  await ledger.setStatus(key, event.status, undefined, false, event.toolCounts)
}