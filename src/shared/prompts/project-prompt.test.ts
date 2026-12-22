import { MessageRoleEnum, type Message, type SessionFolder } from '@shared/types'
import { describe, expect, test } from 'vitest'
import { resolveNewChatPrompt } from '../defaults'
import {
  applyProjectPrompt,
  applyConversationPrompt,
  resolveConversationPrompt,
  buildProjectPromptSection,
  normalizeProjectPrompt,
  resolveProjectPrompt,
} from './project-prompt'

function folder(id: string, prompt?: string): SessionFolder {
  return { id, name: id.toUpperCase(), ...(prompt === undefined ? {} : { prompt }) }
}

function systemMessage(text: string, id = 'sys'): Message {
  return { id, role: MessageRoleEnum.System, timestamp: 1, contentParts: [{ type: 'text', text }] }
}

function userMessage(text = 'hello'): Message {
  return { id: 'u1', role: MessageRoleEnum.User, timestamp: 2, contentParts: [{ type: 'text', text }] }
}

function textOf(message: Message): string {
  return message.contentParts
    .filter((part) => part.type === 'text')
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

describe('normalizeProjectPrompt', () => {
  test('keeps configured text verbatim, including surrounding whitespace inside a real prompt', () => {
    expect(normalizeProjectPrompt('  Be terse.  ')).toBe('  Be terse.  ')
  })

  test('treats empty and whitespace-only prompts as no custom prompt', () => {
    expect(normalizeProjectPrompt('')).toBeUndefined()
    expect(normalizeProjectPrompt('   \n\t ')).toBeUndefined()
    expect(normalizeProjectPrompt(undefined)).toBeUndefined()
  })
})

describe('resolveProjectPrompt', () => {
  const folders = [folder('a', 'Project A prompt'), folder('b', '   '), folder('c')]

  test('returns the selected project prompt', () => {
    expect(resolveProjectPrompt(folders, 'a')).toBe('Project A prompt')
  })

  test('inherits the default for a whitespace-only prompt', () => {
    expect(resolveProjectPrompt(folders, 'b')).toBeUndefined()
  })

  test('inherits the default when the project has no prompt configured', () => {
    expect(resolveProjectPrompt(folders, 'c')).toBeUndefined()
  })

  test('inherits the default outside a project, for an unknown project, or without a folder list', () => {
    expect(resolveProjectPrompt(folders, undefined)).toBeUndefined()
    expect(resolveProjectPrompt(folders, 'missing')).toBeUndefined()
    expect(resolveProjectPrompt(undefined, 'a')).toBeUndefined()
  })

  test('reads only the selected project, so an edit to one never shows up on another', () => {
    expect(resolveProjectPrompt([folder('a', 'A only')], 'b')).toBeUndefined()
  })
})

describe('live chat prompt', () => {
  test('cleared and deleted projects inherit the latest default without mutating old messages', () => {
    const history = [systemMessage('Old project prompt'), userMessage()]
    const settings = { defaultPrompt: 'New default', promptTemplates: [] }
    for (const folders of [[folder('a', ' ')], []]) {
      const effective = resolveConversationPrompt(settings, folders, { folderId: 'a' })
      expect(textOf(applyConversationPrompt(history, effective)[0])).toBe('New default')
    }
    expect(textOf(history[0])).toBe('Old project prompt')
  })
})

describe('applyProjectPrompt', () => {
  test('replaces the standing prompt instead of appending to it', () => {
    const messages = [systemMessage('Default chat prompt'), userMessage()]

    const applied = applyProjectPrompt(messages, 'Project A prompt')

    expect(applied).toHaveLength(2)
    expect(textOf(applied[0])).toBe('Project A prompt')
    expect(applied[1]).toBe(messages[1])
  })

  test('includes the prompt exactly once when several system messages exist', () => {
    const messages = [systemMessage('Default', 'sys-1'), systemMessage('Later note', 'sys-2'), userMessage()]

    const applied = applyProjectPrompt(messages, 'Project A prompt')

    expect(applied.filter((message) => textOf(message) === 'Project A prompt')).toHaveLength(1)
    expect(textOf(applied[1])).toBe('Later note')
  })

  test('adds a standing prompt to a conversation that has none', () => {
    const applied = applyProjectPrompt([userMessage()], 'Project A prompt')

    expect(applied).toHaveLength(2)
    expect(applied[0].role).toBe(MessageRoleEnum.System)
    expect(textOf(applied[0])).toBe('Project A prompt')
  })

  test('leaves stored history untouched', () => {
    const stored = systemMessage('Default chat prompt')
    const messages = [stored, userMessage()]

    applyProjectPrompt(messages, 'Project A prompt')

    expect(textOf(stored)).toBe('Default chat prompt')
    expect(messages[0]).toBe(stored)
  })

  test('returns the list unchanged when the project has no usable prompt', () => {
    const messages = [systemMessage('Default chat prompt'), userMessage()]

    expect(applyProjectPrompt(messages, '   ')).toBe(messages)
    expect(applyProjectPrompt(messages, undefined)).toBe(messages)
  })
})

describe('buildProjectPromptSection', () => {
  test('is empty for an inheriting project', () => {
    expect(buildProjectPromptSection('')).toBe('')
    expect(buildProjectPromptSection(undefined)).toBe('')
  })

  test('carries the prompt once, fenced as project instructions', () => {
    const section = buildProjectPromptSection('Only answer in haiku.')

    expect(section).toContain('## Project Prompt')
    expect(section.match(/Only answer in haiku\./g)).toHaveLength(1)
  })
})

describe('resolveNewChatPrompt with project prompts', () => {
  const settings = { defaultPrompt: 'Global default', promptTemplates: [] }

  test('the project prompt wins over the default chat prompt', () => {
    expect(resolveNewChatPrompt(settings, 'a', [folder('a', 'Project A prompt')])).toBe('Project A prompt')
  })

  test('the project prompt wins over a legacy assigned template', () => {
    const withTemplate = {
      defaultPrompt: 'Global default',
      promptTemplates: [{ id: 't1', name: 'Legacy', content: 'Template prompt', assignedFolderId: 'a' }],
    }

    expect(resolveNewChatPrompt(withTemplate, 'a', [folder('a', 'Project A prompt')])).toBe('Project A prompt')
    expect(resolveNewChatPrompt(withTemplate, 'a', [folder('a')])).toBe('Template prompt')
    expect(resolveNewChatPrompt(withTemplate, 'a', [folder('a', '')])).toBe('Global default')
    expect(resolveNewChatPrompt(withTemplate, 'a', [])).toBe('Global default')
  })

  test('an inheriting project keeps the legacy template and default behavior', () => {
    expect(resolveNewChatPrompt(settings, 'a', [folder('a', '  ')])).toBe('Global default')
    expect(resolveNewChatPrompt(settings, undefined, [folder('a', 'Project A prompt')])).toBe('Global default')
  })

  test('legacy callers without a folder list keep resolving as before', () => {
    expect(resolveNewChatPrompt(settings, 'a')).toBe('Global default')
    expect(resolveNewChatPrompt({ defaultPrompt: 'Global default', promptTemplates: [] }, undefined)).toBe(
      'Global default'
    )
  })
})
