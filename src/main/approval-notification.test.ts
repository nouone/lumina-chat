import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import { describe, expect, it, vi } from 'vitest'
import { createApprovalNotifier, pendingApprovalSummary } from './approval-notification'

function request(overrides: Partial<BasicChatApprovalRequest> = {}): BasicChatApprovalRequest {
  return {
    requestId: 'req-1',
    sessionId: 'session-1',
    runId: 'run-1',
    replyMessageId: 'reply-1',
    toolCallId: 'call-1',
    toolName: 'run_command',
    workingDirectory: 'C:/work',
    argumentsDigest: 'digest',
    uiPayload: { type: 'user_exec_approval', command: 'git commit -m x' },
    policy: {
      approvalMode: 'smart',
      workingDirectories: ['C:/work'],
      safety: { blockedSites: [], protectedFolders: [], alwaysAskCommands: [] },
    },
    status: 'pending',
    createdAt: 1,
    expiresAt: 2,
    ...overrides,
  }
}

describe('approval notification (Slice 7j)', () => {
  it('notifies once per pending request and opens the session/request on click', () => {
    const show = vi.fn()
    const openTarget = vi.fn()
    const notifier = createApprovalNotifier({
      isSupported: () => true,
      isWindowPresentAndFocused: () => false,
      show,
      openTarget,
    })
    notifier.notify({ sessionId: 'session-1', request: request() })
    notifier.notify({ sessionId: 'session-1', request: request() })
    expect(show).toHaveBeenCalledOnce()
    expect(show.mock.calls[0][0]).toMatchObject({
      title: 'Lumina Chat — Approval required',
      body: 'git commit -m x',
    })
    show.mock.calls[0][0].onClick()
    expect(openTarget).toHaveBeenCalledWith({ sessionId: 'session-1', requestId: 'req-1' })
  })

  it('stays silent for resolved, denied and expired requests and when the window is focused', () => {
    const show = vi.fn()
    let focused = false
    const notifier = createApprovalNotifier({
      isSupported: () => true,
      isWindowPresentAndFocused: () => focused,
      show,
      openTarget: vi.fn(),
    })
    for (const status of ['approved', 'denied', 'expired'] as const) {
      notifier.notify({ sessionId: 'session-1', request: request({ requestId: `r-${status}`, status }) })
    }
    expect(show).not.toHaveBeenCalled()
    focused = true
    notifier.notify({ sessionId: 'session-1', request: request({ requestId: 'r-focused' }) })
    expect(show).not.toHaveBeenCalled()
    focused = false
    notifier.notify({ sessionId: 'session-1', request: request({ requestId: 'r-visible' }) })
    expect(show).toHaveBeenCalledOnce()
  })

  it('does nothing when notifications are unsupported', () => {
    const show = vi.fn()
    const notifier = createApprovalNotifier({
      isSupported: () => false,
      isWindowPresentAndFocused: () => false,
      show,
      openTarget: vi.fn(),
    })
    notifier.notify({ sessionId: 'session-1', request: request() })
    expect(show).not.toHaveBeenCalled()
  })

  it('summarizes each approval payload kind', () => {
    expect(pendingApprovalSummary(request())).toBe('git commit -m x')
    expect(
      pendingApprovalSummary(
        request({ uiPayload: { type: 'file_mutation_approval', title: 'write note.txt', preview: '', } })
      )
    ).toBe('write note.txt')
    expect(
      pendingApprovalSummary(
        request({
          uiPayload: {
            type: 'mcp_tool_approval',
            serverId: 'srv',
            serverName: 'Fixture',
            toolName: 'echo',
            argsPreview: '{}',
          },
        })
      )
    ).toBe('Fixture / echo')
  })
})
