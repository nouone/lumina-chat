import type { Message } from './types'
import { wrapInSystemReminder } from './utils/system-reminder'

// Voice replies: the user turn holds only what the person said (a voice send is
// stored verbatim and flagged `voiceInput`), and the answer style is added to
// the outgoing request only, as a `<system-reminder>` on the spoken turn - the
// same request-only mechanism as the time-gap reminders. Never persisted, so
// titles (Lamina titles from the first user message and strips
// <system-reminder>), previews, search and exports see the user's own words.
//
// The system prompt never changes, so switching between voice and typing does
// not invalidate the engine's prompt cache. Only the turn being answered gets
// the reminder: when the next turn arrives, the previous turn's reminder drops
// out, which re-processes just the last exchange (a short spoken reply), and
// long voice chats do not carry one instruction copy per turn. A typed
// follow-up (desktop or phone text box) has no flag and gets normal replies.
export const VOICE_MODE_INSTRUCTION =
  'This message was spoken, and your reply will be read aloud by text-to-speech. ' +
  'Answer in natural, conversational, speakable language.\n' +
  '- Answer the actual question; do not repeat or paraphrase it.\n' +
  '- Expand abbreviations as you go (say "November", not "Nov"); do not explain terms unless asked.\n' +
  '- Use complete natural sentences; turn lists and tables into brief spoken explanations.\n' +
  '- No markdown, no code blocks, no URLs, no visual formatting.\n' +
  '- Speak numbers, dates and units in words.\n' +
  '- Keep it brief: one to three short sentences unless the question needs more.\n' +
  '- Never announce what you are doing; ask a question back only when truly necessary.'

/**
 * Request-only: when the latest user turn was spoken, a voice-style
 * `<system-reminder>` is inserted right after it (`sequenceMessages` merges it
 * into that turn's tail). Earlier voice turns and typed turns get nothing.
 */
export function insertVoiceReminder(messages: Message[]): Message[] {
  let last = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user' || message.isSummary || message.isForkMarker) continue
    // Injected reminders (time gaps) are user-role but carry no flag of their
    // own; skip past them to the real turn.
    if (message.id.startsWith('time-gap-reminder-')) continue
    last = i
    break
  }
  if (last < 0 || messages[last].voiceInput !== true) return messages
  const reminder: Message = {
    id: `voice-reminder-${messages[last].id}`,
    role: 'user',
    timestamp: messages[last].timestamp,
    contentParts: [{ type: 'text', text: wrapInSystemReminder(VOICE_MODE_INSTRUCTION) }],
  }
  return [...messages.slice(0, last + 1), reminder, ...messages.slice(last + 1)]
}

// Chats from before this change stored the instruction inside the user text,
// as one block ending in a blank line. Shown without it; sent to the model as
// stored, so existing conversations keep a stable prompt prefix.
export const LEGACY_VOICE_MARKER = 'You are responding through a voice interface.'

export function stripLegacyVoiceInstruction(text: string): string {
  if (!text.startsWith(LEGACY_VOICE_MARKER)) return text
  const end = text.indexOf('\n\n')
  return end < 0 ? text : text.slice(end + 2)
}
