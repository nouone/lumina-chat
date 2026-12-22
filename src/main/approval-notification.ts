/**
 * Slice 7j: main-side desktop notification when a persisted approval request
 * becomes pending and no desktop window is visible and focused. Deduplicated
 * per request; resolved, denied or expired requests never notify.
 */
import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatApprovalMirrorEvent } from '@shared/basic-chat-runs'

/** One-line summary of the reviewed action for the notification body. */
export function pendingApprovalSummary(request: BasicChatApprovalRequest): string {
  const payload = request.uiPayload
  switch (payload.type) {
    case 'user_exec_approval':
    case 'command_escalation_approval': {
      const command = payload.command.trim()
      return command.length > 180 ? `${command.slice(0, 177)}...` : command
    }
    case 'file_mutation_approval':
    case 'app_action_approval':
      return payload.title
    case 'mcp_tool_approval':
      return `${payload.serverName} / ${payload.toolName}`
    default:
      return 'Approval required'
  }
}

export interface ApprovalNotifierDeps {
  isSupported(): boolean
  /** True when a desktop window exists, is visible and focused. */
  isWindowPresentAndFocused(): boolean
  show(options: { title: string; body: string; onClick(): void }): void
  openTarget(target: { sessionId: string; requestId: string }): void
}

export function createApprovalNotifier(deps: ApprovalNotifierDeps) {
  const notified = new Set<string>()
  return {
    notify(event: BasicChatApprovalMirrorEvent): void {
      const request = event.request
      if (request.status !== 'pending') return
      if (notified.has(request.requestId)) return
      notified.add(request.requestId)
      if (notified.size > 512) {
        const oldest = notified.values().next().value
        if (oldest !== undefined) notified.delete(oldest)
      }
      if (!deps.isSupported()) return
      if (deps.isWindowPresentAndFocused()) return
      const target = { sessionId: request.sessionId, requestId: request.requestId }
      deps.show({
        title: 'Lumina Chat — Approval required',
        body: pendingApprovalSummary(request),
        onClick: () => deps.openTarget(target),
      })
    },
  }
}

export type ApprovalNotifier = ReturnType<typeof createApprovalNotifier>
