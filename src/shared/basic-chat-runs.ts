import type { Message } from './types'

export const BASIC_CHAT_RUNS = {
  create: 'basic-chat:create',
  send: 'basic-chat:send',
  read: 'basic-chat:read',
  cancel: 'basic-chat:cancel',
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
  runs: BasicChatRun[]
}

export interface BasicChatRead {
  session: BasicChatSession
  revision: number | null
  messages: Message[]
}

export interface BasicChatStorage {
  create(session: BasicChatSession): Promise<void>
  read(sessionId: string): Promise<BasicChatRead | undefined>
  admit(sessionId: string, run: BasicChatRun, revision: number | null): Promise<void>
  checkpoint(sessionId: string, run: BasicChatRun): Promise<void>
}

export const basicChatStorageArgument = '--lumina-basic-chat-storage'
export const basicChatStorageRequest = 'basic-chat-storage:request'
export const basicChatStorageResponse = 'basic-chat-storage:response'
export const basicChatStorageReady = 'basic-chat-storage:ready'

export type BasicChatStorageRequest =
  | { type: 'inventory' }
  | { type: 'read'; sessionId: string }
