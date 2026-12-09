import { describe, expect, it } from 'vitest'
import type { Message } from './types'
import { insertVoiceReminder, LEGACY_VOICE_MARKER, stripLegacyVoiceInstruction } from './voice-mode'

const user = (id: string, voice = false): Message => ({
  id,
  role: 'user',
  timestamp: 1,
  ...(voice ? { voiceInput: true } : {}),
  contentParts: [{ type: 'text', text: id }],
})
const assistant = (id: string): Message => ({ id, role: 'assistant', timestamp: 2, contentParts: [{ type: 'text', text: id }] })

describe('voice mode', () => {
  it('adds the reminder right after the spoken turn being answered', () => {
    const out = insertVoiceReminder([user('q', true)])
    expect(out.map((m) => m.id)).toEqual(['q', 'voice-reminder-q'])
    const text = out[1].contentParts[0].type === 'text' ? out[1].contentParts[0].text : ''
    expect(text.startsWith('<system-reminder>')).toBe(true)
    expect(text).toContain('read aloud')
  })

  it('adds nothing for a typed turn, even after a voice exchange', () => {
    const messages = [user('v', true), assistant('a'), user('typed')]
    expect(insertVoiceReminder(messages)).toBe(messages)
  })

  it('marks only the latest spoken turn, and looks past injected time reminders', () => {
    const out = insertVoiceReminder([
      user('v1', true),
      assistant('a1'),
      user('v2', true),
      { ...user('time-gap-reminder-9'), id: 'time-gap-reminder-9' },
    ])
    expect(out.map((m) => m.id)).toEqual(['v1', 'a1', 'v2', 'voice-reminder-v2', 'time-gap-reminder-9'])
  })

  it('shows legacy voice turns without the instruction block that used to be stored in the text', () => {
    const legacy = `${LEGACY_VOICE_MARKER} Answer the request below.\n- Keep it brief.\n\nWhat is the weather?`
    expect(stripLegacyVoiceInstruction(legacy)).toBe('What is the weather?')
    expect(stripLegacyVoiceInstruction('What is the weather?')).toBe('What is the weather?')
  })
})
