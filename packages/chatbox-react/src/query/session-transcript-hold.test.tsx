// @vitest-environment jsdom
import { SessionEventBus } from '@chatbox/core/application/session'
import type { SessionTranscriptPage, SessionTranscriptRequest } from '@chatbox/core/ports'
import { QueryClient } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useSessionTranscript } from './session-transcript'
import { SessionQueryBridge } from './session-query-bridge'

vi.mock('@chatbox/core/ports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chatbox/core/ports')>()),
  DEFAULT_TRANSCRIPT_PAGE_BYTES: 2 * 1024 * 1024,
}))

function page(request: SessionTranscriptRequest, messageId = 'last'): SessionTranscriptPage {
  return {
    record: { id: request.sessionId, name: 'Conversation', activeThreadId: 'thread', storageFormat: 'rows' },
    revision: 1,
    payloadBytes: 100,
    messages: [
      {
        sessionId: request.sessionId,
        threadId: 'thread',
        messageId,
        parentMessageId: null,
        activeChildId: null,
        siblingOrder: 0,
        kind: 'message',
        status: 'settled',
        createdAt: 0,
        updatedAt: 0,
        branchId: null,
        message: { id: messageId, role: 'user', contentParts: [] },
      },
    ],
    threads: [
      {
        sessionId: request.sessionId,
        threadId: 'thread',
        threadOrder: -1,
        name: 'Current',
        createdAt: 0,
        rootMessageId: messageId,
        activeLeafMessageId: messageId,
      },
    ],
    anchor: { threadId: 'thread', messageId },
    older: null,
    newer: null,
  }
}

// Switching conversations remounts the transcript hook with a fresh, empty
// window. The composed hook must hold the previous conversation's last-ready
// rows on screen until the new window is ready, so the switch does not flash an
// empty pane (field: chat switching flickered / fully refreshed).
describe('useSessionTranscript held window on conversation switch', () => {
  it('holds the previous conversation rows until the new window is ready, then swaps', async () => {
    const client = new QueryClient()
    const events = new SessionEventBus()
    // The composed hook reads through options.source.readSessionTranscriptWindow
    // (rendererApplication.sessions in the app), not the window controller's
    // readTranscriptWindow.
    let releaseB: ((page: SessionTranscriptPage) => void) | undefined
    const readSessionTranscriptWindow = vi.fn(
      (request: SessionTranscriptRequest) =>
        request.sessionId === 'B'
          ? // B's read stays pending until the test releases it, so the hold is
            // observable instead of resolving synchronously.
            new Promise<SessionTranscriptPage>((resolve) => {
              releaseB = () => resolve(page(request, 'b-message'))
            })
          : Promise.resolve(page(request, 'a-message'))
    )
    const source = { readSessionTranscriptWindow } as never
    const bridge = new SessionQueryBridge(client, source, events)
    const options = { platform: 'electron' as const, source, bridge }

    // Conversation A loads fully and its layout is acknowledged.
    const first = renderHook(({ sessionId }) => useSessionTranscript({ ...options, sessionId }), {
      initialProps: { sessionId: 'A' },
    })
    await waitFor(() => expect(first.result.current.rows).toHaveLength(1))
    expect(first.result.current.rows[0]?.messageId).toBe('a-message')
    act(() => {
      first.result.current.controller.acknowledgeLayout(first.result.current.layout!.requestId)
    })
    await waitFor(() => expect(first.result.current.firstWindowReady).toBe(true))
    first.unmount()

    // Conversation B mounts with a read still pending: the hook must still show
    // A's rows (the hold), not an empty transcript.
    const second = renderHook(({ sessionId }) => useSessionTranscript({ ...options, sessionId }), {
      initialProps: { sessionId: 'B' },
    })
    expect(second.result.current.rows[0]?.messageId).toBe('a-message')
    expect(second.result.current.firstWindowReady).toBe(false)

    // Releasing B's read lets its own rows replace the held ones once its layout
    // is acknowledged.
    act(() => {
      releaseB?.()
    })
    // The controller reaches its layout phase on its own; acknowledge it directly
    // (the composed result masks the held window's layout/operation on purpose).
    await waitFor(() =>
      expect(second.result.current.controller.getSnapshot().layout).not.toBeNull()
    )
    act(() => {
      second.result.current.controller.acknowledgeLayout(
        second.result.current.controller.getSnapshot().layout!.requestId
      )
    })
    await waitFor(() => expect(second.result.current.firstWindowReady).toBe(true))
    expect(second.result.current.sessionId).toBe('B')
    expect(second.result.current.rows[0]?.messageId).toBe('b-message')
  })
})