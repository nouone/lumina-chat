import { estimateTokens } from '@shared/token-estimation/tokenizer'
import type { AttachmentContentPort } from '../../ports'
import type { Message, SessionSettings } from '../../types'

// Bound the entire serialized attachment section (not each file independently).
export const NAMING_ATTACHMENT_TOKEN_BUDGET = 1024
const MAX_ATTACHMENTS = 8
const MAX_SAMPLE_CHARS = 4096

export async function readNamingAttachments(
  messages: Message[],
  resolver: AttachmentContentPort,
  settings: SessionSettings
): Promise<string | undefined> {
  const files = messages
    .slice(0, 5)
    .filter((message) => message.role === 'user')
    .flatMap((message) => message.files ?? [])
  const seen = new Set<string>()
  const candidates: { name: string; text: string }[] = []
  for (const file of files) {
    if (
      !file.storageKey ||
      seen.has(file.storageKey) ||
      file.parserType === 'sandbox-raw' ||
      file.sessionAttachmentAvailability === 'blocked'
    )
      continue
    seen.add(file.storageKey)
    if (seen.size > MAX_ATTACHMENTS) break
    // This is the same parsed-text blob used by conversation context assembly.
    // Never inspect arbitrary local paths or raw binary data for naming.
    const key = file.storageKey
    const content = await Promise.resolve()
      .then(() => resolver.read(key))
      .catch(() => null)
    const sample = content?.trimStart().slice(0, MAX_SAMPLE_CHARS)
    if (sample?.trim()) candidates.push({ name: file.name.slice(0, 80), text: sample })
  }
  if (!candidates.length) return undefined
  const model =
    settings.provider && settings.modelId ? { provider: settings.provider, modelId: settings.modelId } : undefined
  const count = (value: string) => estimateTokens(value, model) || new TextEncoder().encode(value).length
  const excerpts: typeof candidates = []
  for (const [index, candidate] of candidates.entries()) {
    // Give each readable file an equal share; unused quota can carry forward.
    const share = Math.floor(
      (NAMING_ATTACHMENT_TOKEN_BUDGET - count(JSON.stringify(excerpts))) / (candidates.length - index)
    )
    let text = candidate.text
    while (text && count(JSON.stringify({ name: candidate.name, text })) > share - 4) {
      text = text.slice(0, Math.floor(text.length * 0.75))
    }
    if (text.trim()) excerpts.push({ name: candidate.name, text })
  }
  const serialized = JSON.stringify(excerpts)
  return excerpts.length && count(serialized) <= NAMING_ATTACHMENT_TOKEN_BUDGET ? serialized : undefined
}
