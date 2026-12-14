import type { Message, SessionSettings } from './types'

export const BASIC_CHAT_RUNS = {
  create: 'basic-chat:create',
  send: 'basic-chat:send',
  read: 'basic-chat:read',
  cancel: 'basic-chat:cancel',
  auxiliary: 'basic-chat:auxiliary',
  imagePaint: 'basic-chat:image-paint',
} as const

export interface BasicChatSelection {
  provider: string
  modelId: string
}

export interface BasicChatCommand {
  sessionId: string
  commandId: string
  text: string
  suppressDesktopAutoRead?: boolean
}

export interface BasicChatRun {
  id: string
  commandId: string
  status: 'running' | 'completed' | 'failed' | 'canceled' | 'interrupted'
  user: Message
  reply: Message
}

export interface BasicChatSession {
  id: string
  selection: BasicChatSelection
  /** Copilot this session was started from, when any; drives its memory defaults. */
  copilotId?: string
  runs: BasicChatRun[]
}

export type BasicChatAuxiliaryPurpose = 'autoTitle' | 'summary' | 'commandAssessment' | 'ocr'

/** Portable content part for an auxiliary prompt: text, or image data for OCR. */
export type BasicChatAuxiliaryContentPart = { type: 'text'; text: string } | { type: 'image'; image: string }

export interface BasicChatAuxiliaryTool {
  name: string
  description?: string
  /** Portable JSON schema; the host validates model input against it. */
  inputSchema: Record<string, unknown>
}

/** A credential-bearing auxiliary model call (title, summary, command assessment). */
export interface BasicChatAuxiliaryCommand {
  /** Stable per-operation identity; when absent the host mints one. Cancel uses it. */
  operationId?: string
  purpose: BasicChatAuxiliaryPurpose
  sessionId?: string
  /** Explicit provider/model selection; when absent the host resolves its default. */
  selection?: BasicChatSelection
  messages: { role: 'system' | 'user' | 'assistant'; content: string | BasicChatAuxiliaryContentPart[] }[]
  tools?: BasicChatAuxiliaryTool[]
  maxSteps?: number
}

export interface BasicChatAuxiliaryResult {
  id: string
  text: string
  toolCalls: { toolName: string; args: unknown }[]
}

/** A credential-bearing image paint request admitted by the desktop host. */
export interface BasicChatImagePaintCommand {
  /** Stable per-operation identity; when absent the host mints one. Cancel uses it. */
  operationId?: string
  /** Explicit provider/model selection for the image paint. */
  selection: BasicChatSelection
  prompt: string
  /** Portable reference-image data admitted by the caller (data URLs). */
  referenceImages?: string[]
  num: number
  aspectRatio?: string
}

export interface BasicChatImagePaintResult {
  id: string
  images: string[]
}

export const basicChatImagePaintProgress = 'basic-chat:image-paint-progress'

/** One in-flight paint image forwarded to the initiating window during an operation. */
export interface BasicChatImagePaintProgressEvent {
  operationId: string
  image: string
}

export interface BasicChatRead {
  session: BasicChatSession
  revision: number | null
  messages: Message[]
  /** Authoritative session settings (working directories, frozen snapshot, provider options). */
  settings: SessionSettings
}

export interface BasicChatStorage {
  create(session: BasicChatSession): Promise<void>
  read(sessionId: string): Promise<BasicChatRead | undefined>
  admit(sessionId: string, run: BasicChatRun, revision: number | null): Promise<void>
  checkpoint(sessionId: string, run: BasicChatRun): Promise<void>
  /**
   * Fenced settings patch for prompt-preparation persistence (frozen snapshot).
   * Resolves false when the session revision moved since the read, so a late
   * write never clobbers a newer session state.
   */
  updateSessionSettings?(sessionId: string, patch: Partial<SessionSettings>, revision: number | null): Promise<boolean>
}

export const basicChatStorageArgument = '--lumina-basic-chat-storage'
export const basicChatStorageRequest = 'basic-chat-storage:request'
export const basicChatStorageResponse = 'basic-chat-storage:response'
export const basicChatStorageReady = 'basic-chat-storage:ready'

export type BasicChatStorageRequest = { type: 'inventory' } | { type: 'read'; sessionId: string }
