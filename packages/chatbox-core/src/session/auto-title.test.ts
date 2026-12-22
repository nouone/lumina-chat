import { describe, expect, it } from 'vitest'
import {
  buildNameGenerationAttemptKey,
  DEFAULT_INBOX_SESSION_ID,
  isNameGenerationAttemptKeyForSession,
  sanitizeGeneratedSessionName,
  isNamingInstructionEcho,
  fallbackConversationName,
  shouldBackfillThreadName,
} from './auto-title'

describe('sanitizeGeneratedSessionName', () => {
  it('strips quotes and multiline think blocks', () => {
    expect(sanitizeGeneratedSessionName('"Beijing Travel Plan"')).toBe('Beijing Travel Plan')
    expect(sanitizeGeneratedSessionName('<think>\nreasoning\nmore\n</think>\nWeekend Plan')).toBe('Weekend Plan')
  })

  it('returns empty when only a think block remains', () => {
    expect(sanitizeGeneratedSessionName('<think>\nonly thinking\n</think>')).toBe('')
  })
})

describe('naming instruction echoes', () => {
  it.each(['name the conversation', 'Name this chat.', 'Conversation title', 'The name is:'])(
    'rejects %s', (title) => expect(isNamingInstructionEcho(title)).toBe(true)
  )
  it('keeps a meaningful title and bounds the fallback', () => {
    expect(isNamingInstructionEcho('Apprentice Clockmakers Tale')).toBe(false)
    expect(isNamingInstructionEcho('Name this conversation: Beijing travel plan')).toBe(true)
    expect(isNamingInstructionEcho('Name this conversation Beijing travel plan')).toBe(true)
    expect(fallbackConversationName('Name this conversation: Beijing travel plan')).toBe('Name this conversation Beijing travel plan')
    expect(fallbackConversationName('  tell me a story  ')).toBe('Tell me a story')
    expect(Array.from(fallbackConversationName('a'.repeat(100))).length).toBe(64)
  })
})

describe('threadName header backfill', () => {
  it('accepts only a named historical header with a missing field', () => {
    expect(shouldBackfillThreadName({ id: 's', name: 'Travel' })).toBe(true)
    expect(shouldBackfillThreadName({ id: 's', name: 'Untitled' })).toBe(false)
    expect(shouldBackfillThreadName({ id: DEFAULT_INBOX_SESSION_ID, name: 'Just chat' })).toBe(false)
    expect(shouldBackfillThreadName({ id: 's', name: 'Travel', threadName: '' })).toBe(false)
    expect(shouldBackfillThreadName({ id: 's', name: 'Travel', threadName: 'Thread' })).toBe(false)
  })
})

describe('thread naming keys', () => {
  it('scopes attempt keys to a session and optional thread identity', () => {
    expect(buildNameGenerationAttemptKey('thread', 'session-1')).toBe('thread:session-1')
    expect(buildNameGenerationAttemptKey('thread', 'session-1', 'user-1')).toBe('thread:session-1:user-1')
    expect(isNameGenerationAttemptKeyForSession('thread:session-1:user-1', 'session-1')).toBe(true)
    expect(isNameGenerationAttemptKeyForSession('thread:session-10', 'session-1')).toBe(false)
    expect(isNameGenerationAttemptKeyForSession('name:session-1', 'session-1')).toBe(true)
  })
})
