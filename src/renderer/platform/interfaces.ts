import type { FileEditRequest, FileEditResult } from '@shared/file-edits'
/** biome-ignore-all lint/suspicious/noExplicitAny: <any> */

import type { SessionRowStorePort } from '@chatbox/core/ports'
import type { LocalMemoryScanResult } from '@shared/agent-persona/memory-import'
import type { AnalyticsEventParams } from '@shared/analytics'
import type {
  BuiltInBrowserRequest,
  BuiltInBrowserResults,
  BuiltInBrowserTabs,
  BuiltInBrowserViewRequest,
} from '@shared/built-in-browser'
import type { RawCommandOutputFilter } from '@shared/command-output-filter'
import type { PlatformType as SharedPlatformType } from '@shared/platform'
import type { RunOpenRequest, RunQuitChoice, RunStopNotice, RunSummary } from '@shared/run-recovery'
import type {
  SandboxExecLanguage,
  SandboxExecResult,
  SandboxOperationResult,
  SandboxReadResult,
} from '@shared/sandbox-provider'
import type { Config, Language, Settings, ShortcutSetting } from '@shared/types'
import type { WorkspaceInstructionsResult } from '@shared/types/workspace-instructions'
import type { ImageGenerationStorage } from '@/storage/ImageGenerationStorage'
import type { SessionMetaStorage } from '@/storage/SessionMetaStorage'
import type { Terminal } from './desktop-terminal'
import type { KnowledgeBaseController } from './knowledge-base/interface'
import type { SessionAttachmentRagController } from './session-attachment-rag/interface'

export type PlatformType = SharedPlatformType

export interface Storage {
  /** Copy a value inside the backend; returns false when the source is absent. */
  copyStoreValue?(source: string, destination: string): Promise<boolean>
  /** Return unused storage pages to the file system. */
  compactStore?(): Promise<void>
  /** Removes several keys at once; the batch is atomic where the backend supports transactions. */
  delStoreValues?(keys: string[]): Promise<void>
  getStorageType(): string
  setStoreValue(key: string, value: any): Promise<void>
  getStoreValue(key: string): Promise<any>
  delStoreValue(key: string): Promise<void>
  getAllStoreValues(): Promise<{ [key: string]: any }>
  getAllStoreKeys(): Promise<string[]>
  setAllStoreValues(data: { [key: string]: any }): Promise<void>
}

/** One tab of a conversation's built-in browser, as the side panel drives it. */
export interface BuiltInBrowserTabControls {
  navigate(url: string): Promise<void>
  goBack(): Promise<void>
  goForward(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  /** Snapshot requests resolve to a still of the page; visible captures keep the page shown. */
  setView(request: BuiltInBrowserViewRequest): Promise<string | null>
}

/** Desktop-only browser with its own persistent profile for reading rendered or signed-in pages. */
export interface BuiltInBrowser {
  /** The conversation whose pages this browser acts on, when it is bound to one. */
  readonly sessionId?: string
  /** Performs one request on the conversation's pages; aborting `signal` cancels it. */
  request<Request extends BuiltInBrowserRequest>(
    request: Request,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BuiltInBrowserResults[Request['kind']]>
  endRun?(runId: string): Promise<void>
  getTabs(): Promise<BuiltInBrowserTabs>
  onTabsChange(callback: (tabs: BuiltInBrowserTabs) => void): () => void
  /** Opens an empty tab and resolves to its id. */
  openTab(): Promise<string>
  closeTab(tabId: string): Promise<void>
  tab(tabId: string): BuiltInBrowserTabControls
  /**
   * Gives this draft conversation's tabs, pages included, to the saved conversation `sessionId`;
   * resolves to false when there was nothing to hand over or that conversation has tabs already.
   */
  handOff?(sessionId: string): Promise<boolean>
  /** Closes every conversation's tabs and clears the shared website profile, signing out of websites. */
  clearData(): Promise<void>
  /** Closes the conversation's tabs and removes the files its runs downloaded. */
  dispose(): Promise<void>
}

export interface Platform extends Storage {
  type: PlatformType
  builtInBrowser?: BuiltInBrowser & { forSession(sessionId: string): BuiltInBrowser }
  /** Application-level terminal host (main-process PTY host), independent of conversations. */
  terminal?: Terminal
  /** Whether this platform is backed by the Electron main/preload bridge. */
  isDesktopLike: boolean

  exporter: Exporter
  resourceFiles?: ResourceFileStorage

  // System-related

  getVersion(): Promise<string>
  getPlatform(): Promise<string>
  getArch(): Promise<string>
  shouldUseDarkColors(): Promise<boolean>
  onSystemThemeChange(callback: () => void): () => void
  onWindowShow(callback: () => void): () => void
  /**
   * Fires when the app surface becomes active enough for the user to see and interact with it.
   * Desktop maps this to Electron BrowserWindow focus; Web maps to window focus / visible tab;
   * Mobile maps to Capacitor app active / visible WebView.
   */
  onWindowFocused(callback: () => void): () => void
  /**
   * Returns whether the current app surface is active enough to start user-visible UI work.
   * This is a product-level visibility/focus signal, not a strict DOM document focus guarantee.
   */
  isWindowFocused(): Promise<boolean>
  onUpdateDownloaded(callback: () => void): () => void
  onUpdaterChecking?(callback: () => void): () => void
  onUpdaterAvailable?(callback: (data: { version: string }) => void): () => void
  onUpdaterNotAvailable?(callback: () => void): () => void
  onUpdaterProgress?(
    callback: (data: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void
  ): () => void
  onUpdaterDownloaded?(callback: (data: { version: string }) => void): () => void
  onUpdaterError?(callback: (data: { message: string }) => void): () => void
  checkForUpdate?(): Promise<{ started: boolean }>
  setTaskCloseProtection?(active: boolean): Promise<void>
  onTaskCloseRequest?(callback: () => void): () => void
  /** Main is quitting: cancel renderer-owned runs (active Judge sessions) before teardown. */
  onAppShutdown?(callback: () => void): () => void
  finishTaskClose?(confirmed: boolean): Promise<void>
  /** Desktop: run counts for the tray tooltip and the quit guard. */
  reportRunSummary?(summary: RunSummary): Promise<void>
  /** Desktop: a run stopped and needs the user; main shows a notification that opens it. */
  notifyRunStopped?(notice: RunStopNotice): Promise<void>
  /** Desktop: Quit was requested while runs are active. */
  onRunQuitRequest?(callback: () => void): () => void
  /** Desktop: answers the quit guard. `stop` quits; `keep` hides the window to the tray. */
  finishRunQuit?(choice: RunQuitChoice): Promise<void>
  onRunOpenRequest?(callback: (request: RunOpenRequest) => void): () => void
  onNavigate?(callback: (path: string) => void): () => void
  openLink(url: string): Promise<void>
  getDeviceName(): Promise<string>
  getInstanceName(): Promise<string>
  getLocale(): Promise<Language>
  ensureShortcutConfig(config: ShortcutSetting): Promise<void>
  ensureProxyConfig(config: { proxy?: string }): Promise<void>
  relaunch(): Promise<void>

  // Data config

  getConfig(): Promise<Config>
  getSettings(): Promise<Settings>
  listProviderModels?(providerId: string): Promise<import('@shared/types').ProviderModelInfo[]>
  /** Desktop: mediated connection test/ping; main resolves credentials from the committed snapshot. */
  testModelConnection?(
    request: {
      providerId: string
      modelId: string
      modelType?: import('@shared/types').ProviderModelInfo['type']
      mode: 'capabilities' | 'ping'
      vision?: boolean
    },
    hooks?: {
      onStateChange?: (state: import('@shared/provider-connection').ModelConnectionTestState) => void
      signal?: AbortSignal
    }
  ): Promise<import('@shared/provider-connection').ModelConnectionResult>
  /** Desktop: per-provider credential status booleans from the committed snapshot (no raw values). */
  getProviderCredentialStatus?(): Promise<
    Record<string, import('@shared/provider-connection').ProviderCredentialStatus>
  >
  desktopSettings?: import('@shared/desktop-settings').DesktopSettingsClient

  // Blob storage

  getStoreBlob(key: string): Promise<string | null>
  setStoreBlob(key: string, value: string): Promise<void>
  delStoreBlob(key: string): Promise<void>
  listStoreBlobKeys(): Promise<string[]>

  // Tracking

  initTracking(): Promise<void> | void
  trackingEvent(name: string, params: AnalyticsEventParams): Promise<void> | void

  // Notifications
  shouldShowAboutDialogWhenStartUp(): Promise<boolean>

  appLog(level: string, message: string): Promise<void>

  // Log export and management
  exportLogs(): Promise<string> // Return log content
  clearLogs(): Promise<void> // Clear logs

  ensureAutoLaunch(enable: boolean): Promise<void>

  parseFileLocally(file: File): Promise<{ key?: string; isSupported: boolean; errorCode?: string }>
  getLocalFilePath(file: File): string
  readLocalFileContent?(filePath: string): Promise<string | null>
  fsRead?(params: { filePath: string; offset?: number; limit?: number; boundaryRoots?: string[] }): Promise<{
    success: boolean
    content?: string
    startLine?: number
    endLine?: number
    totalLines?: number
    truncatedLineCount?: number
    error?: string
  }>
  readWorkspaceInstructions?(directories: string[]): Promise<WorkspaceInstructionsResult>
  fsList?(params: { dirPath: string }): Promise<{ success: boolean; content?: string; error?: string }>
  fsSearch?(params: {
    pattern: string
    dirPath: string
    regex?: boolean
    include?: string
    /**
     * Judge review boundary: when present (empty array included), the main
     * process confines dirPath to these roots (realpath + junction walk) before
     * searching. Renderer-side lexical checks are advisory; this is authoritative.
     */
    boundaryRoots?: string[]
  }): Promise<{ success: boolean; content?: string; error?: string }>
  /** Read host image bytes (read-only, size-capped in the main process). */
  fsReadImage?(params: { filePath: string }): Promise<{ success: boolean; bytes?: ArrayBuffer; error?: string }>
  fsWrite?(params: { filePath: string; content: string }): Promise<{ success: boolean; error?: string }>
  fsEdit?(params: FileEditRequest): Promise<FileEditResult>

  // Parse file using MinerU service (Desktop only)
  parseFileWithMineru?(
    file: File,
    apiToken: string
  ): Promise<{ success: boolean; content?: string; error?: string; cancelled?: boolean }>

  // Cancel MinerU parsing task (Desktop only)
  cancelMineruParse?(filePath: string): Promise<{ success: boolean; error?: string }>

  // parseUrl(url: string): Promise<{ key: string, title: string }>

  isFullscreen(): Promise<boolean>
  setFullscreen(enabled: boolean): Promise<void>
  installUpdate(): Promise<void>

  getKnowledgeBaseController(): KnowledgeBaseController
  getSessionAttachmentRagController(): SessionAttachmentRagController

  getImageGenerationStorage(): ImageGenerationStorage

  getSessionMetaStorage(): SessionMetaStorage

  getSessionRowStore(): SessionRowStorePort

  // Sandbox operations (Desktop only)
  // Single code-execution entry point for all platforms: code is fed to the sandboxed process
  // via stdin (macOS/Linux under SRT confinement, Windows natively with no OS sandbox).
  sandboxExecCode?(params: {
    code: string
    language: SandboxExecLanguage
    timeout?: number
    sessionId?: string
    toolCallId?: string
    outputFilter?: RawCommandOutputFilter
  }): Promise<SandboxExecResult>
  sandboxRunCommand?(params: {
    command: string
    shell: 'bash' | 'powershell'
    workdir?: string
    timeout?: number
    sessionId?: string
    toolCallId: string
  }): Promise<import('@shared/sandbox-provider').SandboxRunCommandResult>
  sandboxRead?(params: {
    filePath: string
    offset?: number
    limit?: number
    sessionId?: string
  }): Promise<SandboxReadResult>
  sandboxWrite?(params: {
    filePath: string
    content: string
    sessionId?: string
    checkpoint?: { runId: string; toolCallId: string }
  }): Promise<{ success: boolean; error?: string }>
  sandboxEdit?(params: FileEditRequest & { sessionId?: string; checkpoint?: { runId: string; toolCallId: string } }): Promise<FileEditResult>
  sandboxLs?(params: { dirPath: string; sessionId?: string }): Promise<SandboxOperationResult>
  sandboxSearch?(params: {
    pattern: string
    path: string
    regex?: boolean
    include?: string
    sessionId?: string
  }): Promise<SandboxOperationResult>
  sandboxFind?(params: { dirPath: string; pattern?: string; sessionId?: string }): Promise<SandboxOperationResult>
  sandboxKill?(params?: { sessionId?: string; toolCallId?: string }): Promise<{ killed: boolean }>

  // Programmatic Tool Calling (Desktop only): the isolated VM runs in main;
  // every tool call inside the program is bridged back through this listener so
  // the renderer's permission and approval machinery decides.
  sandboxPtcExec?(params: import('@shared/ptc/protocol').PtcExecParams): Promise<
    import('@shared/ptc/protocol').PtcExecOutcome
  >
  sandboxPtcCancel?(params: import('@shared/ptc/protocol').PtcCancelParams): Promise<{ cancelled: boolean }>
  onPtcBridgeRequest?(callback: (request: import('@shared/ptc/protocol').PtcBridgeRequest) => void): () => void
  sandboxPtcBridgeResponse?(message: import('@shared/ptc/protocol').PtcBridgeResponseMessage): void
  sandboxPtcBridgeResume?(message: import('@shared/ptc/protocol').PtcBridgeResponseMessage): void
  /** Re-attach to an execution suspended at an approval boundary; resolves with the final outcome. */
  sandboxPtcAttach?(params: import('@shared/ptc/protocol').PtcAttachParams): Promise<
    import('@shared/ptc/protocol').PtcExecOutcome
  >
  sandboxReset?(params?: { sessionId?: string }): Promise<{ success: boolean; error?: string }>
  sandboxStatus?(params?: {
    sessionId?: string
  }): Promise<{ state: string; workingDirectory?: string | null; platform?: string; homeDirectory?: string }>
  /** Resolve a session's sandbox working directory without initializing the sandbox. */
  sandboxResolveWorkingDir?(params: { sessionId: string }): Promise<{ workingDirectory: string | null }>
  sandboxCheckAvailability?(): Promise<{ available: boolean; reason?: string }>

  // Sandbox temp dir operations (Desktop only, for code execution)
  sandboxInitTemp?(params: { sessionId: string; workingDirectories?: string[] }): Promise<{
    success: boolean
    workingDirectory?: string
    acceptedWorkingDirectories?: string[]
    error?: string
  }>
  sandboxCopyFile?(params: {
    content: string
    targetFilename: string
    sessionId?: string
  }): Promise<{ success: boolean; sandboxPath?: string; error?: string }>
  sandboxCopyBlob?(params: {
    blobKey: string
    targetFilename: string
    sessionId?: string
  }): Promise<{ success: boolean; sandboxPath?: string; error?: string }>
  sandboxSeedBlobs?(params: {
    items: Array<{ blobKey: string; targetFilename: string }>
    sessionId?: string
  }): Promise<{
    success: boolean
    results: Array<{ targetFilename: string; success: boolean; skipped: boolean; sandboxPath?: string; error?: string }>
    error?: string
  }>
  sandboxExportFile?(params: {
    sandboxPath: string
    suggestedName?: string
  }): Promise<{ success: boolean; localPath?: string; error?: string }>
  sandboxPersistArtifact?(params: {
    sandboxPath: string
    sessionId: string
    displayName?: string
  }): Promise<{ success: boolean; artifactPath?: string; error?: string }>
  sandboxHasArtifacts?(params: { sessionId: string }): Promise<{ has: boolean }>
  sandboxRemoveArtifacts?(params: { sessionId: string }): Promise<{ success: boolean; error?: string }>
  sandboxReadFileBase64?(params: {
    filePath: string
    /** Reject files larger than this many bytes before reading them into memory. */
    maxBytes?: number
  }): Promise<{ success: boolean; base64?: string; error?: string }>
  sandboxReadFileBytes?(params: {
    filePath: string
    /** Reject files larger than this many bytes before reading them into memory. */
    maxBytes?: number
  }): Promise<{ success: boolean; bytes?: ArrayBuffer; error?: string }>
  sandboxCreateHtmlPreview?(params: { filePath: string }): Promise<{ success: boolean; url?: string; error?: string }>

  // Directory dialog (Desktop only)
  openDirectoryDialog?(): Promise<{ canceled: boolean; path?: string }>
  /** Scan local Claude/Codex memory files for import candidates (desktop only). */
  scanLocalAgentMemories?(): Promise<LocalMemoryScanResult>

  // window controls
  minimize(): Promise<void>

  maximize(): Promise<void>

  unmaximize(): Promise<void>

  closeWindow(): Promise<void>

  isMaximized(): Promise<boolean>

  onMaximizedChange(callback: (isMaximized: boolean) => void): () => void
}

/** Raw bytes in managed resource files, including their stored text or data URL encoding. */
export interface ResourceFileStorage {
  open(key: string): Promise<import('@chatbox/core/io').ClosableByteSource | null>
  create(key: string): Promise<import('@chatbox/core/io').ByteSink>
}

export interface StreamingExportResult {
  boundedMemory: boolean
  delivery?: 'share-sheet'
  pendingDownload?: {
    filename: string
    blob: Blob
  }
}

export interface Exporter {
  exportBlob: (filename: string, blob: Blob, encoding?: 'utf8' | 'ascii' | 'utf16') => Promise<void>
  exportTextFile: (filename: string, content: string) => Promise<void>
  exportImageFile: (basename: string, base64: string) => Promise<void>
  exportByUrl: (filename: string, url: string) => Promise<void>
  exportStreamingFile: (
    filename: string,
    dataCallback: () => AsyncGenerator<Uint8Array, void, unknown>,
    mimeType: string,
    signal?: AbortSignal,
    requirements?: { requiresStreaming: boolean; estimatedBytes?: number }
  ) => Promise<StreamingExportResult>
}
