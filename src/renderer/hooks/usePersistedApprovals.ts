import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'
import {
  getPersistedApprovals,
  loadPersistedApprovals,
  subscribePersistedApprovals,
} from '@/stores/persistedApprovalsStore'

const EMPTY: BasicChatApprovalRequest[] = []

/**
 * The session's persisted approval requests when the main-host client is
 * active; with the flag off it reports no host and an empty list.
 */
export function usePersistedApprovals(sessionId: string | undefined) {
  const host = typeof window !== 'undefined' && Boolean(mainBasicChatClient())
  useEffect(() => {
    if (!host || !sessionId) return
    void loadPersistedApprovals(sessionId)
  }, [host, sessionId])
  const requests = useSyncExternalStore(subscribePersistedApprovals, () =>
    host ? getPersistedApprovals(sessionId) : EMPTY
  )
  const refresh = useCallback(async () => {
    if (!host || !sessionId) return
    await loadPersistedApprovals(sessionId)
  }, [host, sessionId])
  return { host, requests, refresh }
}

/** The persisted request bound to one tool call, when the main-host client is active. */
export function usePersistedApprovalRequest(sessionId: string | undefined, toolCallId: string) {
  const { host, requests } = usePersistedApprovals(sessionId)
  return { host, request: requests.find((request) => request.toolCallId === toolCallId) }
}
