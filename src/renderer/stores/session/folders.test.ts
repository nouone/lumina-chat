// @vitest-environment jsdom

import type { SessionFolder } from '@shared/types'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const { state } = vi.hoisted(() => ({ state: { folders: [] as SessionFolder[] } }))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: {
      updateSessionFolders: vi.fn((update: (folders: SessionFolder[]) => SessionFolder[] | null) => {
        state.folders = update(state.folders) ?? state.folders
        return Promise.resolve(state.folders)
      }),
      listSessionFolders: vi.fn(async () => state.folders),
    },
  },
}))

import { uiStore } from '../uiStore'
import { createSessionFolder, deleteSessionFolder, getSessionProjectPrompt, renameSessionFolder, setSessionFolderPrompt } from './folders'

describe('createSessionFolder', () => {
  beforeEach(() => {
    state.folders = []
    uiStore.setState({ collapsedSessionFolderIds: [] })
  })

  test('creates a named project without a directory', async () => {
    const folder = await createSessionFolder('Notes')

    expect(folder).toMatchObject({ name: 'Notes' })
    expect(folder?.workingDirectory).toBeUndefined()
    expect(state.folders).toEqual([folder])
  })

  test('names a directory project after the directory when the name is empty', async () => {
    const folder = await createSessionFolder('', '/Users/me/code/chatbox/')

    expect(folder).toMatchObject({ name: 'chatbox', workingDirectory: '/Users/me/code/chatbox' })
  })

  test('returns and expands the project that already collects the directory', async () => {
    state.folders = [{ id: 'existing', name: 'Chatbox', workingDirectory: '/Users/me/code/chatbox' }]
    uiStore.setState({ collapsedSessionFolderIds: ['existing'] })

    const folder = await createSessionFolder('Other', '/Users/me/code/chatbox/')

    expect(folder?.id).toBe('existing')
    expect(state.folders).toHaveLength(1)
    expect(uiStore.getState().collapsedSessionFolderIds).toEqual([])
  })
})

describe('project prompts', () => {
  beforeEach(() => {
    state.folders = [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta', prompt: 'Beta prompt' },
    ]
  })

  test('a new prompt persists on the project it was written for', async () => {
    await setSessionFolderPrompt('a', 'Alpha prompt')

    expect(state.folders[0]).toEqual({ id: 'a', name: 'Alpha', prompt: 'Alpha prompt' })
    expect(state.folders[1]).toEqual({ id: 'b', name: 'Beta', prompt: 'Beta prompt' })
  })

  test('overwriting replaces the previous prompt', async () => {
    await setSessionFolderPrompt('b', 'Beta prompt v2')

    expect(state.folders[1].prompt).toBe('Beta prompt v2')
  })

  test('clearing removes the prompt so the project inherits the default', async () => {
    await setSessionFolderPrompt('b', '')

    expect(state.folders[1]).toEqual({ id: 'b', name: 'Beta' })
    expect('prompt' in state.folders[1]).toBe(false)
  })

  test('whitespace-only text is not stored as a custom prompt', async () => {
    await setSessionFolderPrompt('a', '   \n ')

    expect('prompt' in state.folders[0]).toBe(false)
  })

  test('renaming a project keeps its prompt', async () => {
    await renameSessionFolder('b', 'Beta renamed')

    expect(state.folders[1]).toEqual({ id: 'b', name: 'Beta renamed', prompt: 'Beta prompt' })
  })

  test('deleting a project removes its prompt', async () => {
    await deleteSessionFolder('b')

    expect(state.folders).toEqual([{ id: 'a', name: 'Alpha' }])
    expect(JSON.stringify(state.folders)).not.toContain('Beta prompt')
  })

  test('getSessionProjectPrompt reads the live project list', async () => {
    expect(await getSessionProjectPrompt('b')).toBe('Beta prompt')

    await setSessionFolderPrompt('b', '   ')
    expect(await getSessionProjectPrompt('b')).toBeUndefined()
  })

  test('getSessionProjectPrompt inherits outside a project and for a removed project', async () => {
    expect(await getSessionProjectPrompt(undefined)).toBeUndefined()
    expect(await getSessionProjectPrompt('gone')).toBeUndefined()
  })

  test('a project created after a prompt exists starts without a custom prompt', async () => {
    const folder = await createSessionFolder('Gamma')

    expect(folder?.prompt).toBeUndefined()
    expect(await getSessionProjectPrompt(folder?.id)).toBeUndefined()
  })
})
