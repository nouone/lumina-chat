import type { Message, SessionFolder, Settings } from '../types'
import { MessageRoleEnum } from '../types'
import { cloneMessage } from '../utils/message'

/**
 * The prompt storage shape is one optional `prompt` per project (session
 * folder), keyed by the folder's stable id. Everything that needs to know
 * "which prompt does this conversation get" goes through this module:
 * the Chat Settings editor, new-chat seeding, and generation.
 */

/** The fields this module reads; keeps callers free of the full folder record. */
export type ProjectPromptSource = Pick<SessionFolder, 'id'> & { prompt?: string }

/**
 * Normalizes a project prompt to storage form: blank or whitespace-only text
 * is not a custom prompt, it means "inherit the default chat prompt".
 */
export function normalizeProjectPrompt(prompt?: string | null): string | undefined {
  if (typeof prompt !== 'string') return undefined
  return prompt.trim() ? prompt : undefined
}

/**
 * The custom prompt configured for `folderId`, or `undefined` when the
 * conversation has no project, the project is unknown, or its prompt is empty.
 */
export function resolveProjectPrompt(
  folders: readonly ProjectPromptSource[] | undefined | null,
  folderId?: string,
  templates: Settings['promptTemplates'] = []
): string | undefined {
  if (!folderId || !folders) return undefined
  const folder = folders.find((item) => item.id === folderId)
  if (!folder) return undefined
  // A legacy assignment is a project prompt until it is explicitly cleared.
  return normalizeProjectPrompt(folder.prompt === undefined
    ? templates.find((template) => template.assignedFolderId === folderId)?.content
    : folder.prompt)
}

/** Resolve only the configurable chat instruction; Copilot instructions are separate. */
export function resolveConversationPrompt(
  settings: Pick<Settings, 'defaultPrompt' | 'promptTemplates'>,
  folders: readonly ProjectPromptSource[] | undefined | null,
  session: { folderId?: string; copilotId?: string }
): string | undefined {
  const custom = resolveProjectPrompt(folders, session.folderId, settings.promptTemplates)
  return custom ?? (session.copilotId ? undefined : settings.defaultPrompt)
}

/** Apply a request-only override, preserving a Copilot's standing instruction. */
export function applyConversationPrompt(messages: Message[], prompt: string | undefined, copilotId?: string): Message[] {
  if (prompt === undefined) return messages
  if (copilotId) {
    if (!normalizeProjectPrompt(prompt)) return messages
    const index = messages.findIndex((message) => message.role === MessageRoleEnum.System)
    if (index !== -1) {
      return messages.map((message, i) => i === index ? {
        ...message, contentParts: [...message.contentParts, { type: 'text', text: `\n${prompt}` }]
      } : message)
    }
  }
  if (!prompt.trim()) {
    const index = messages.findIndex((message) => message.role === MessageRoleEnum.System)
    return messages.filter((_, i) => i !== index)
  }
  return applyProjectPrompt(messages, prompt)
}

/**
 * Replaces the conversation's standing prompt with the project prompt in the
 * message list handed to the model. Request-only: stored history is untouched.
 *
 * The session's own prompt is the first system message of a chat (it is seeded
 * from the default chat prompt when the chat is created), so that message is
 * replaced rather than appended to — the project prompt replaces the default,
 * it never stacks on top of it. A conversation without a system message gets
 * one, so the project prompt still reaches the model exactly once.
 */
export function applyProjectPrompt(messages: Message[], projectPrompt?: string | null): Message[] {
  const normalized = normalizeProjectPrompt(projectPrompt)
  if (!normalized) return messages
  const index = messages.findIndex((message) => message.role === MessageRoleEnum.System)
  if (index === -1) {
    return [
      {
        id: 'project-system-prompt',
        role: MessageRoleEnum.System,
        timestamp: messages[0]?.timestamp ?? Date.now(),
        contentParts: [{ type: 'text', text: normalized }],
      },
      ...messages,
    ]
  }
  return messages.map((message, ix) => {
    if (ix !== index) return message
    const copy = cloneMessage(message)
    copy.contentParts = [{ type: 'text', text: normalized }]
    return copy
  })
}

/**
 * Agent mode assembles its own system prompt and never carries the chat's
 * standing prompt, so the project prompt rides as its own section instead of
 * replacing anything. Empty string when the project has no custom prompt, so
 * projects without one keep the exact prompt bytes they have today.
 */
export function buildProjectPromptSection(projectPrompt?: string | null): string {
  const normalized = normalizeProjectPrompt(projectPrompt)
  if (!normalized) return ''
  return `\n## Project Prompt\nThis conversation belongs to a project with a custom prompt that replaces the default chat prompt. Follow it wherever it conflicts with default behavior.\n\n<project_prompt>\n${normalized.trim()}\n</project_prompt>\n`
}

/** The prompt text a project prompt produced inside a message, for assertions. */
export function projectPromptSectionText(projectPrompt?: string | null): string {
  return normalizeProjectPrompt(projectPrompt)?.trim() ?? ''
}
