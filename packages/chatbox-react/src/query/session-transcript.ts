import type { SessionTranscriptOrigin } from '@chatbox/core/ports'
import { useEffect, useMemo } from 'react'
import type { SessionQueryBridge } from './session-query-bridge'
import type { SessionQuerySource } from './session-query-options'
import {
  sessionTranscriptPageSize,
  type SessionTranscriptWindowState,
  type SessionTranscriptViewportAnchor,
} from './session-transcript-window'
import { useSessionTranscriptWindow } from './use-session-transcript-window'

export interface SessionTranscriptOptions {
  sessionId: string
  platform: 'rn' | 'capacitor' | 'electron' | 'web'
  source: Pick<SessionQuerySource, 'readSessionTranscriptWindow' | 'prefetchSessionThreadLinks'>
  bridge: SessionQueryBridge
  initialOrigin?: SessionTranscriptOrigin
  captureAnchor?(): SessionTranscriptViewportAnchor | null
}

export function useSessionTranscript(options: SessionTranscriptOptions) {
  const source = useMemo(
    () => ({
      prefetchThreadLinks: options.source.prefetchSessionThreadLinks
        ? (request: import('@chatbox/core/ports').SessionThreadRequest & { signal?: AbortSignal }) =>
            options.source.prefetchSessionThreadLinks!(request)
        : undefined,
      readTranscriptWindow: (request: Parameters<SessionQuerySource['readSessionTranscriptWindow']>[0]) =>
        options.source.readSessionTranscriptWindow(request),
    }),
    [options.source]
  )
  const state = useSessionTranscriptWindow({
    sessionId: options.sessionId,
    pageSize: sessionTranscriptPageSize(options.platform),
    source,
    initialOrigin: options.initialOrigin,
    captureAnchor: options.captureAnchor,
  })
  useEffect(
    () => options.bridge.registerWindow(options.sessionId, state.controller),
    [options.bridge, options.sessionId, state.controller]
  )
  // Switching conversations remounts this hook with a fresh, empty window, and
  // the blank frame between "old chat gone" and "new chat read" is the visible
  // flicker. Hold the previous session's last-ready window on screen until the
  // new one is actually ready, then swap in one step. The held state is display
  // only: the controller, bridge registration and live updates below still all
  // belong to the current session.
  const held = useHeldTranscriptWindow(options.sessionId, state)
  const messages = useMemo(() => held.rows.map((row) => row.message), [held.rows])
  return {
    ...state,
    ...held,
    messages,
    // The controller, bridge and live-update handles always belong to the CURRENT
    // session: a held previous chat's window must never hand its controller (and
    // with it its sessionId, rows and operations) to the chat being loaded into.
    controller: state.controller,
    loadOlder: state.controller.loadOlder,
    loadNewer: state.controller.loadNewer,
    jumpToEdge: state.controller.navigate,
    isLoadingOlder: state.operation?.kind === 'older' && state.operation.phase === 'reading',
    isLoadingNewer: state.operation?.kind === 'newer' && state.operation.phase === 'reading',
    isJumping: state.operation?.kind === 'navigate' && state.operation.phase !== 'error',
    error: state.operation?.error ?? null,
    retry: state.controller.retry,
  }
}

/**
 * The last fully-loaded transcript window, kept across mounts so a conversation
 * switch can hold the previous chat's rows on screen while the new one reads.
 * Module-level because switching conversations REMOUNTS the hook with a fresh,
 * empty window — a per-mount ref would start empty and flash the blank pane.
 */
let lastReadyTranscriptWindow: SessionTranscriptWindowState | null = null

/**
 * Keeps the previous session's transcript visible while a newly mounted window
 * reads its first one. Returns the live state untouched once the new window is
 * ready, or while there is nothing to hold (first load, error).
 */
function useHeldTranscriptWindow(sessionId: string, state: SessionTranscriptWindowState): SessionTranscriptWindowState {
  const ready = state.firstWindowReady
  if (ready && state.rows.length > 0) lastReadyTranscriptWindow = state
  const held = lastReadyTranscriptWindow
  const showHeld = !state.layout && !ready && !state.operation?.error && held !== null && held.sessionId !== sessionId
  const shown = showHeld ? held : state
  return {
    ...shown,
    // Readiness always reflects the LIVE window: a held previous chat was ready,
    // but the chat being loaded into is not, and the UI gates its scroll/follow
    // behaviour on this flag.
    firstWindowReady: ready,
    // The held window is frozen display: its live-operation flags must not leak
    // into the loading chat's UI (spinners, jump indicators).
    operation: showHeld ? null : shown.operation,
    layout: showHeld ? null : shown.layout,
  }
}
