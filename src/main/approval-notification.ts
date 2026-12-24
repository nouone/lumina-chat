/**
 * Slice 7j: main-side desktop notification when a persisted approval request
 * becomes pending and no desktop window is visible and focused. Deduplicated
 * per request; resolved, denied or expired requests never notify.
 */
import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatApprovalMirrorEvent, BasicChatRunMirrorEvent } from '@shared/basic-chat-runs'

/** A finished run notifies only when it ran at least this long; quick replies you are watching do not. */
export const RUN_FINISHED_NOTIFY_MIN_MS = 20_000
/** A run that pauses shortly after an approval notice is that approval, already notified. */
const APPROVAL_PAUSE_WINDOW_MS = 5_000
/** How long a pause waits for its approval notice before notifying on its own. */
const PAUSE_SETTLE_MS = 1_500

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** One-line summary of the reviewed action for the notification body. */
export function pendingApprovalSummary(request: BasicChatApprovalRequest): string {
  const payload = request.uiPayload
  switch (payload.type) {
    case 'user_exec_approval':
    case 'command_escalation_approval':
      return `Run command: ${clip(payload.command.trim(), 160)}`
    case 'file_mutation_approval':
      return payload.title
    case 'app_action_approval':
      // Scheduled tasks: say what will run, not only its name.
      if (payload.action === 'scheduled_tasks.save') {
        const prompt = payload.preview.split('\n\n').at(-1)?.trim() ?? ''
        return prompt ? `${payload.title} — ${clip(prompt, 120)}` : payload.title
      }
      return payload.title
    case 'mcp_tool_approval':
      return `${payload.serverName} / ${payload.toolName}: ${clip(payload.argsPreview, 120)}`
    default:
      return 'Approval required'
  }
}

export interface ApprovalNotifierDeps {
  isSupported(): boolean
  /** True when a desktop window exists, is visible and focused. */
  isWindowPresentAndFocused(): boolean
  show(options: { title: string; body: string; onClick(): void }): void
  openTarget(target: { sessionId: string; requestId?: string }): void
  now?(): number
  /** Phone push for the same notice; sent whether or not the desktop window is focused. */
  push?(notice: { sessionId: string; title: string; body: string; tag: string }): void
}

export function createApprovalNotifier(deps: ApprovalNotifierDeps) {
  const notified = new Set<string>()
  const now = () => deps.now?.() ?? Date.now()
  /** replyId -> when its run started, to time finished runs. */
  const started = new Map<string, number>()
  /** sessionId -> when an approval notice last went out for it. */
  const approvalNotifiedAt = new Map<string, number>()
  const showRun = (event: BasicChatRunMirrorEvent, title: string, body: string, chatName?: string) => {
    deps.push?.({ sessionId: event.sessionId, title: chatName ? `${chatName} — ${title}` : title, body, tag: event.sessionId })
    if (!deps.isSupported() || deps.isWindowPresentAndFocused()) return
    deps.show({
      title: chatName ? `${chatName} — ${title}` : `Lumina Chat — ${title}`,
      body,
      onClick: () => deps.openTarget({ sessionId: event.sessionId }),
    })
  }
  return {
    /**
     * Run status notices: finished (after RUN_FINISHED_NOTIFY_MIN_MS), failed, and paused for you
     * (a budget or step limit; an approval pause already has its own notice). Shown only while the
     * window is not focused. `chatName` resolves the chat's title for the notice.
     */
    notifyRun(event: BasicChatRunMirrorEvent, chatName?: () => Promise<string | undefined>): void {
      const name = async () => {
        try {
          return await chatName?.()
        } catch {
          return undefined
        }
      }
      if (event.status === 'running') {
        if (!started.has(event.replyId)) started.set(event.replyId, now())
        if (started.size > 256) started.delete(started.keys().next().value as string)
        return
      }
      const startedAt = started.get(event.replyId)
      if (event.status === 'waiting') {
        setTimeout(() => {
          const approvalAt = approvalNotifiedAt.get(event.sessionId)
          if (approvalAt !== undefined && now() - approvalAt < APPROVAL_PAUSE_WINDOW_MS) return
          void name().then((chat) => showRun(event, 'Waiting for you', 'The run paused and needs you to continue.', chat))
        }, PAUSE_SETTLE_MS)
        return
      }
      started.delete(event.replyId)
      if (event.status === 'completed') {
        const ran = startedAt === undefined ? 0 : now() - startedAt
        if (ran < RUN_FINISHED_NOTIFY_MIN_MS) return
        void name().then((chat) => showRun(event, 'Finished', `Finished in ${formatDuration(ran)}.`, chat))
      } else if (event.status === 'failed') {
        void name().then((chat) => showRun(event, 'Failed', 'The run failed. Open the chat to see the error.', chat))
      }
    },
    notify(event: BasicChatApprovalMirrorEvent, chatName?: () => Promise<string | undefined>): void {
      const request = event.request
      if (request.status !== 'pending') return
      if (notified.has(request.requestId)) return
      notified.add(request.requestId)
      approvalNotifiedAt.set(request.sessionId, now())
      const send = (chat?: string) => {
        const title = chat ? `${chat} — Approval required` : 'Approval required'
        deps.push?.({ sessionId: request.sessionId, title, body: pendingApprovalSummary(request), tag: request.sessionId })
        if (!deps.isSupported()) return
        if (deps.isWindowPresentAndFocused()) return
        const target = { sessionId: request.sessionId, requestId: request.requestId }
        deps.show({
          title: chat ? title : 'Lumina Chat — Approval required',
          body: pendingApprovalSummary(request),
          onClick: () => deps.openTarget(target),
        })
      }
      if (chatName) void chatName().then(send, () => send())
      else send()
      if (notified.size > 512) {
        const oldest = notified.values().next().value
        if (oldest !== undefined) notified.delete(oldest)
      }
    },
  }
}

export type ApprovalNotifier = ReturnType<typeof createApprovalNotifier>
