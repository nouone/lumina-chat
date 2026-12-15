import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatApprovalMirrorEvent } from '@shared/basic-chat-runs'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'

const EMPTY: BasicChatApprovalRequest[] = []
const requestsBySession = new Map<string, BasicChatApprovalRequest[]>()
const revisions = new Map<string, number>()
const inflight = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
let listening = false

function notify() {
  for (const listener of listeners) listener()
}

/** The session's persisted approval requests; only used when the main-host client is active. */
export function getPersistedApprovals(sessionId: string | undefined): BasicChatApprovalRequest[] {
  return sessionId ? (requestsBySession.get(sessionId) ?? EMPTY) : EMPTY
}

export function subscribePersistedApprovals(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Applies one host push event: a created or resolved request replaces or appends its record. */
export function ingestApprovalMirror(event: BasicChatApprovalMirrorEvent): void {
  const current = requestsBySession.get(event.sessionId) ?? EMPTY
  const exists = current.some((request) => request.requestId === event.request.requestId)
  const next = exists
    ? current.map((request) => (request.requestId === event.request.requestId ? event.request : request))
    : [...current, event.request]
  revisions.set(event.sessionId, (revisions.get(event.sessionId) ?? 0) + 1)
  requestsBySession.set(event.sessionId, next)
  notify()
}

function attachMirrorListener(): void {
  if (listening) return
  const desktop = typeof window === 'undefined' ? undefined : window.electronAPI
  if (!desktop?.mainInferenceScheduling || !desktop.onBasicChatApprovalMirror) return
  listening = true
  desktop.onBasicChatApprovalMirror(ingestApprovalMirror)
}

/** Reads the session's persisted requests; a push arriving mid-read wins over the stale snapshot. */
export function loadPersistedApprovals(sessionId: string): Promise<void> {
  const client = mainBasicChatClient()
  if (!client) return Promise.resolve()
  attachMirrorListener()
  const pending = inflight.get(sessionId)
  if (pending) return pending
  const revision = revisions.get(sessionId) ?? 0
  const load = client
    .readApprovals(sessionId)
    .then((list) => {
      if ((revisions.get(sessionId) ?? 0) !== revision) return
      requestsBySession.set(sessionId, list)
      notify()
    })
    .catch(() => {
      // A transient read failure leaves the last projection in place.
    })
    .finally(() => {
      inflight.delete(sessionId)
    })
  inflight.set(sessionId, load)
  return load
}

/** Test helper: clears the projection between test cases. */
export function resetPersistedApprovals(): void {
  requestsBySession.clear()
  revisions.clear()
  inflight.clear()
  listening = false
}
