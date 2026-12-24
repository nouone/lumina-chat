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
      body: 'Run command: git commit -m x',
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
    expect(pendingApprovalSummary(request())).toBe('Run command: git commit -m x')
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
    ).toBe('Fixture / echo: {}')
    expect(
      pendingApprovalSummary(
        request({
          uiPayload: {
            type: 'app_action_approval',
            action: 'scheduled_tasks.save',
            title: 'Create scheduled task: AI news',
            preview: 'This prompt will run on its own.\n\nSchedule: {}\n\nSummarize the top AI news',
          },
        })
      )
    ).toBe('Create scheduled task: AI news — Summarize the top AI news')
  })

  it('names the chat in the notice when it is known', async () => {
    const show = vi.fn()
    const push = vi.fn()
    const notifier = createApprovalNotifier({
      isSupported: () => true,
      isWindowPresentAndFocused: () => false,
      show,
      push,
      openTarget: vi.fn(),
    })
    notifier.notify({ sessionId: 'session-1', request: request() }, async () => 'AI news')
    await vi.waitFor(() => expect(push).toHaveBeenCalled())
    expect(push.mock.calls[0][0]).toMatchObject({ title: 'AI news — Approval required', body: 'Run command: git commit -m x' })
    expect(show.mock.calls[0][0].title).toBe('AI news — Approval required')
  })
})

describe('run notifications', () => {
  function setup(focused = false) {
    let clock = 0
    const show = vi.fn()
    const openTarget = vi.fn()
    const notifier = createApprovalNotifier({
      isSupported: () => true,
      isWindowPresentAndFocused: () => focused,
      show,
      openTarget,
      now: () => clock,
    })
    const run = (status: 'running' | 'waiting' | 'completed' | 'failed' | 'canceled') =>
      notifier.notifyRun({ sessionId: 's1', userMessageId: 'u1', replyId: 'r1', status }, async () => 'Trip plan')
    return { show, openTarget, notifier, run, tick: (ms: number) => (clock += ms) }
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('notifies a run that finished after 20s, with the chat name, and opens the chat on click', async () => {
    const { show, openTarget, run, tick } = setup()
    run('running')
    tick(25_000)
    run('completed')
    await flush()
    expect(show).toHaveBeenCalledOnce()
    expect(show.mock.calls[0][0].title).toBe('Trip plan — Finished')
    expect(show.mock.calls[0][0].body).toBe('Finished in 25s.')
    show.mock.calls[0][0].onClick()
    expect(openTarget).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('stays quiet for quick runs, canceled runs and while the window is focused', async () => {
    const quick = setup()
    quick.run('running')
    quick.tick(5_000)
    quick.run('completed')
    quick.run('running')
    quick.tick(60_000)
    quick.run('canceled')
    const focused = setup(true)
    focused.run('running')
    focused.run('failed')
    await flush()
    expect(quick.show).not.toHaveBeenCalled()
    expect(focused.show).not.toHaveBeenCalled()
  })

  it('notifies failures immediately', async () => {
    const { show, run } = setup()
    run('running')
    run('failed')
    await flush()
    expect(show.mock.calls[0][0].title).toBe('Trip plan — Failed')
  })

  it('notifies a pause unless an approval notice just went out for the chat', async () => {
    vi.useFakeTimers()
    try {
      const plain = setup()
      plain.run('running')
      plain.run('waiting')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(plain.show).toHaveBeenCalledOnce()
      expect(plain.show.mock.calls[0][0].title).toBe('Trip plan — Waiting for you')

      const approval = setup()
      approval.run('running')
      approval.notifier.notify({ sessionId: 's1', request: request({ sessionId: 's1' }) })
      approval.run('waiting')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(approval.show).toHaveBeenCalledOnce()
      expect(approval.show.mock.calls[0][0].title).toBe('Lumina Chat — Approval required')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('phone push from the notifier', () => {
  it('pushes approvals and run notices even while the desktop window is focused', async () => {
    let clock = 0
    const push = vi.fn()
    const show = vi.fn()
    const notifier = createApprovalNotifier({
      isSupported: () => true,
      isWindowPresentAndFocused: () => true,
      show,
      openTarget: vi.fn(),
      now: () => clock,
      push,
    })
    notifier.notify({ sessionId: 'session-1', request: request() })
    notifier.notifyRun({ sessionId: 's1', userMessageId: 'u', replyId: 'r', status: 'running' })
    clock += 30_000
    notifier.notifyRun({ sessionId: 's1', userMessageId: 'u', replyId: 'r', status: 'completed' }, async () => 'Trip plan')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(show).not.toHaveBeenCalled()
    expect(push.mock.calls.map((c) => c[0].title)).toEqual(['Approval required', 'Trip plan — Finished'])
    expect(push.mock.calls[0][0].body).toBe('git commit -m x')
  })
})
