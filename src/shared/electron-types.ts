import type { BlockedBrowserRequest } from './browser-origin'
import type { BuiltInBrowserTabs } from './built-in-browser'
import type { LocalChatCall, LocalChatResult } from './local-chat-api'
import type { PtcBridgeRequest, PtcBridgeResponseMessage } from './ptc/protocol'
import type { RunOpenRequest } from './run-recovery'
import type {
  TerminalCreatePayload,
  TerminalDataPayload,
  TerminalExitPayload,
  TerminalKillPayload,
  TerminalRenamePayload,
  TerminalResizePayload,
  TerminalSessionInfo,
  TerminalWritePayload,
} from './terminal'

export interface ElectronIPC {
  onDesktopSettingsChanged?: (callback: (revision: import('./desktop-settings').SettingsRevision) => void) => () => void
  onModelConnectionProgress?: (
    callback: (event: import('./provider-connection').ModelConnectionProgress) => void
  ) => () => void
  nativeSessionStorage?: boolean
  onNativeSessionEvent?: (
    callback: (event: import('@chatbox/core/application/session').SessionApplicationEvent) => void
  ) => () => void
  mainInferenceScheduling?: boolean
  /** In-flight images of a main-host image paint, bound to the initiating operation. */
  onImagePaintProgress?: (
    callback: (event: import('./basic-chat-runs').BasicChatImagePaintProgressEvent) => void
  ) => () => void
  onBasicChatCompactionMirror?: (
    callback: (event: import('./basic-chat-runs').BasicChatCompactionMirrorEvent) => void
  ) => () => void
  /** Main-host run start/terminal mirror for the renderer's RunLedger gate. */
  onBasicChatRunMirror?: (
    callback: (event: import('./basic-chat-runs').BasicChatRunMirrorEvent) => void
  ) => () => void
  /** Judge review record created or updated on the main host. */
  onBasicChatJudgeMirror?: (
    callback: (event: import('./basic-chat-judge').BasicChatJudgeMirrorEvent) => void
  ) => () => void
  /** Persisted approval request created or resolved on the main host. */
  onBasicChatApprovalMirror?: (
    callback: (event: import('./basic-chat-runs').BasicChatApprovalMirrorEvent) => void
  ) => () => void
  /** Main-host run_program bridged-operation progress. */
  onBasicChatToolProgress?: (
    callback: (event: import('./basic-chat-runs').BasicChatToolProgressEvent) => void
  ) => () => void
  /** Main-host in-progress reply text, pushed while a model step streams. */
  onBasicChatReplyStream?: (
    callback: (event: import('./basic-chat-runs').BasicChatReplyStreamEvent) => void
  ) => () => void
  onLocalChatApiRequest: (handler: (call: LocalChatCall) => Promise<LocalChatResult>) => () => void
  invoke: (channel: string, ...args: any[]) => Promise<any>
  getPathForFile: (file: File) => string
  onSystemThemeChange: (callback: () => void) => () => void
  onWindowMaximizedChanged: (callback: (_: Electron.IpcRendererEvent, windowMaximized: boolean) => void) => () => void
  onTaskCloseRequest: (callback: () => void) => () => void
  /** Main is quitting: cancel renderer-owned runs (active Judge sessions) before teardown. */
  onAppShutdown?: (callback: () => void) => () => void
  /** Main asks the renderer to show the quit guard because runs are active. */
  onRunQuitRequest?: (callback: () => void) => () => void
  /** The user clicked a run-stopped notification: open that run. */
  onRunOpenRequest?: (callback: (request: RunOpenRequest) => void) => () => void
  onWindowShow: (callback: () => void) => () => void
  onWindowFocused: (callback: () => void) => () => void
  onUpdateDownloaded: (callback: () => void) => () => void
  addMcpStdioTransportEventListener: <Args extends unknown[]>(
    transportId: string,
    event: string,
    callback?: (...args: Args) => void
  ) => () => void
  onNavigate: (callback: (path: string) => void) => () => void
  // Pushed by main when background built-in skill sync completes with updates; the renderer refreshes the skill list and tool cache accordingly
  onSkillsBuiltinUpdated: (callback: () => void) => () => void
  onBrowserRequestBlocked?: (callback: (event: BlockedBrowserRequest) => void) => () => void
  onBuiltInBrowserTabs: (callback: (tabs: BuiltInBrowserTabs) => void) => () => void
  /** Programmatic Tool Calling: main pushes one bridge request per tool call made inside a running program. */
  onPtcBridgeRequest: (callback: (request: PtcBridgeRequest) => void) => () => void
  /** Programmatic Tool Calling: renderer answers one bridge request. */
  sendPtcBridgeResponse: (message: PtcBridgeResponseMessage) => void
  /** Programmatic Tool Calling: renderer delivers the post-approval result for a suspended call. */
  sendPtcBridgeResume: (message: PtcBridgeResponseMessage) => void

  /** Auto-updater events */

  // Auto-updater events
  onUpdaterChecking: (callback: () => void) => () => void
  onUpdaterAvailable: (callback: (data: { version: string }) => void) => () => void
  onUpdaterNotAvailable: (callback: () => void) => () => void
  onUpdaterProgress: (
    callback: (data: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void
  ) => () => void
  onUpdaterDownloaded: (callback: (data: { version: string }) => void) => () => void
  onUpdaterError: (callback: (data: { message: string }) => void) => () => void

  /**
   * Application-level terminals (main-process PTY host). The renderer owns no process state;
   * everything here is fire-and-forget over a fixed channel set with strict payload shapes.
   */
  terminal: {
    create: (payload: TerminalCreatePayload) => Promise<{ info?: TerminalSessionInfo; error?: string }>
    write: (payload: TerminalWritePayload) => Promise<{ ok: boolean; error?: string }>
    resize: (payload: TerminalResizePayload) => Promise<{ ok: boolean; error?: string }>
    rename: (payload: TerminalRenamePayload) => Promise<{ ok: boolean; error?: string }>
    kill: (payload: TerminalKillPayload) => Promise<{ ok: boolean; error?: string }>
    list: () => Promise<{ terminals?: TerminalSessionInfo[]; error?: string }>
    onData: (callback: (payload: TerminalDataPayload) => void) => () => void
    onExit: (callback: (payload: TerminalExitPayload) => void) => () => void
  }
}
