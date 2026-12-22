import type { SessionHeader } from '../types'

export const UNTITLED_SESSION_NAME = 'Untitled'
export const DEFAULT_INBOX_SESSION_ID = 'justchat-b612-406a-985b-3ab4d2c482ff'
export const DEFAULT_INBOX_SESSION_NAME = 'Just chat'

export type NameGenerationKind = 'name' | 'thread'

export function isDefaultInboxSession(session: Pick<SessionHeader, 'id' | 'name'>): boolean {
  return session.id === DEFAULT_INBOX_SESSION_ID || session.name === DEFAULT_INBOX_SESSION_NAME
}

export function buildNameGenerationAttemptKey(
  kind: NameGenerationKind,
  sessionId: string,
  threadIdentity?: string
): string {
  return threadIdentity ? `${kind}:${sessionId}:${threadIdentity}` : `${kind}:${sessionId}`
}

export function isNameGenerationAttemptKeyForSession(key: string, sessionId: string): boolean {
  return (
    key === `name:${sessionId}` ||
    key.startsWith(`name:${sessionId}:`) ||
    key === `thread:${sessionId}` ||
    key.startsWith(`thread:${sessionId}:`)
  )
}

export function sanitizeGeneratedSessionName(raw: string): string {
  return raw
    .replace(/['"\u201C\u201D]/g, '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim()
}

/** Reject obvious echoes of the naming task, not actual conversation topics. */
export function isNamingInstructionEcho(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim()
  return /^(?:please )?(?:name|title|rename|give a name to|give a title to) (?:this|the|a) (?:chat|conversation|thread|session)$/.test(normalized)
    || /^(?:conversation|chat|thread|session) (?:title|name)$/.test(normalized)
    || /^(?:the )?(?:title|name)(?: is)?$/.test(normalized)
    || /^name this conversation\b/.test(normalized)
}

/** A grounded fallback, using the user's own opening rather than the naming instruction. */
export function fallbackConversationName(opening: string): string {
  // Colons and semicolons read as prompt syntax in a title; the words stay.
  const text = opening.replace(/[:;]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 10).join(' ')
  const bounded = Array.from(text).slice(0, 64).join('').trimEnd()
  return bounded ? bounded[0].toUpperCase() + bounded.slice(1) : ''
}

/**
 * Historical sessions predate `threadName` (`undefined`). New conversations
 * persist `threadName: ''` so a copilot or other preset name is not copied
 * onto the thread and first-reply naming can still run. Inbox and Untitled
 * also stay unset.
 */
export function shouldBackfillThreadName(session: Pick<SessionHeader, 'id' | 'name' | 'threadName'>): boolean {
  if (session.threadName !== undefined) return false
  if (!session.name || session.name === UNTITLED_SESSION_NAME) return false
  return !isDefaultInboxSession(session)
}
