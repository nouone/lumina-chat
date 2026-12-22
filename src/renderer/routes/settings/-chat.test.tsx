// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { SessionFolder } from '@shared/types'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const { foldersRef, setSettingsMock, setSessionFolderPromptMock, moveSessionMock, templatesRef } = vi.hoisted(() => ({
  foldersRef: { current: [] as SessionFolder[] },
  templatesRef: { current: [] as import('@shared/types').Settings['promptTemplates'] },
  setSettingsMock: vi.fn(),
  setSessionFolderPromptMock: vi.fn(async (_folderId: string, _prompt: string) => undefined),
  moveSessionMock: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: unknown) => config,
}))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessionHooks: {
      useSessionFolders: () => ({ folders: foldersRef.current }),
    },
    sessions: {
      moveSessionToFolder: moveSessionMock,
    },
  },
}))
vi.mock('@/stores/session/folders', () => ({
  setSessionFolderPrompt: setSessionFolderPromptMock,
}))
vi.mock('@/stores/settingsStore', () => {
  const state: Record<string, unknown> = {
    defaultPrompt: 'Global default prompt',
    get promptTemplates() { return templatesRef.current },
    maxContextMessageCount: undefined,
    temperature: undefined,
    topP: undefined,
    stream: true,
    messageLayout: 'bubble',
    showAvatar: true,
    hideSystemPromptMessage: false,
    autoScrollNewMessagesToTop: true,
    autoGenerateTitle: true,
    pauseOnToolCallLimit: true,
    spellCheck: true,
    pasteLongTextAsAFile: true,
    injectDefaultMetadata: true,
    enableMarkdownRendering: true,
    enableLaTeXRendering: false,
    enableMermaidRendering: false,
    autoCollapseCodeBlock: true,
    autoPreviewArtifacts: false,
    setSettings: setSettingsMock,
  }
  const useSettingsStore = (selector: (value: Record<string, unknown>) => unknown) => selector(state)
  return { useSettingsStore, settingsStore: { getState: () => state } }
})

import { RouteComponent } from './chat'

// Mantine internals observe element sizes; jsdom lacks ResizeObserver.
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

// jsdom lacks scrollIntoView; Mantine's combobox scrolls the highlighted option.
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })

function promptSelect() {
  // Mantine puts data-testid on the input itself, so the locator must accept either shape.
  const el = screen.getByTestId(TestId.settings.promptProject)
  return (el instanceof HTMLInputElement ? el : el.querySelector('input')) as HTMLInputElement
}

function promptBox() {
  return screen.getByTestId(TestId.settings.projectPrompt) as HTMLTextAreaElement
}

function defaultPromptBox() {
  return screen.getByTestId(TestId.settings.defaultPrompt) as HTMLTextAreaElement
}

async function chooseProject(label: string) {
  // Mantine opens its dropdown on a plain click in jsdom (see LoggedInView.test.tsx).
  fireEvent.click(promptSelect())
  const option = await screen.findByRole('option', { name: label })
  fireEvent.click(option)
}

function renderPage() {
  return render(
    <MantineProvider>
      <RouteComponent />
    </MantineProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  templatesRef.current = []
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  })
  foldersRef.current = [
    { id: 'a', name: 'Alpha', prompt: 'Alpha project prompt' },
    { id: 'b', name: 'Beta' },
  ]
})

describe('Chat Settings system prompt editor', () => {
  test('the text box edits the default chat prompt until a project is chosen', () => {
    renderPage()

    expect(defaultPromptBox().value).toBe('Global default prompt')
    expect(screen.queryByTestId(TestId.settings.projectPrompt)).toBeNull()
  })

  test('the dropdown lists every project and the default prompt', () => {
    renderPage()

    fireEvent.click(promptSelect())
    expect(screen.getByRole('option', { name: 'Default chat prompt' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Alpha' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Beta' })).toBeTruthy()
  })

  test('selecting a project loads its saved prompt, and another project loads its own', async () => {
    renderPage()

    await chooseProject('Alpha')
    expect(promptBox().value).toBe('Alpha project prompt')

    await chooseProject('Beta')
    expect(promptBox().value).toBe('')
    expect(promptBox().placeholder).toBe('Inherits the default chat prompt when empty.')

    await chooseProject('Alpha')
    expect(promptBox().value).toBe('Alpha project prompt')
  })

  test('selecting projects with legacy assigned templates displays their distinct prompts', async () => {
    foldersRef.current = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]
    templatesRef.current = [
      { id: 'ta', name: 'Legacy A', content: 'Legacy A rules', assignedFolderId: 'a' },
      { id: 'tb', name: 'Legacy B', content: 'Legacy B rules', assignedFolderId: 'b' },
    ]
    renderPage()
    expect(screen.queryByRole('textbox', { name: 'Prompt name' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add prompt' })).toBeNull()
    await chooseProject('Alpha')
    expect(promptBox().value).toBe('Legacy A rules')
    await chooseProject('Beta')
    expect(promptBox().value).toBe('Legacy B rules')
    fireEvent.change(promptBox(), { target: { value: '' } })
    await chooseProject('Alpha')
    expect(setSessionFolderPromptMock).toHaveBeenCalledWith('b', '', true)
    expect(promptBox().value).toBe('Legacy A rules')
  })

  test('editing a project prompt persists automatically without a save button', async () => {
    renderPage()
    await chooseProject('Beta')

    fireEvent.change(promptBox(), { target: { value: 'Beta project prompt' } })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    await waitFor(() => expect(setSessionFolderPromptMock).toHaveBeenCalledWith('b', 'Beta project prompt'))
  })

  test('editing an existing project prompt persists the update', async () => {
    renderPage()
    await chooseProject('Alpha')

    fireEvent.change(promptBox(), { target: { value: 'Alpha prompt v2' } })

    await waitFor(() => expect(setSessionFolderPromptMock).toHaveBeenCalledWith('a', 'Alpha prompt v2'))
  })

  test('clearing the text box writes the blank that restores inheritance', async () => {
    foldersRef.current = [{ id: 'a', name: 'Alpha', prompt: 'Alpha project prompt' }]
    renderPage()
    await chooseProject('Alpha')

    fireEvent.change(promptBox(), { target: { value: '' } })

    await waitFor(() => expect(setSessionFolderPromptMock).toHaveBeenCalledWith('a', ''))
  })

  test('rapid switching keeps each edit with its own project', async () => {
    renderPage()

    await chooseProject('Alpha')
    fireEvent.change(promptBox(), { target: { value: 'Alpha v2' } })
    await chooseProject('Beta')
    fireEvent.change(promptBox(), { target: { value: 'Beta v1' } })

    await waitFor(() => expect(setSessionFolderPromptMock).toHaveBeenCalledTimes(2))
    const writes = setSessionFolderPromptMock.mock.calls.map(([id, text]) => [id, text])
    expect(writes).toEqual([
      ['a', 'Alpha v2'],
      ['b', 'Beta v1'],
    ])
    // The switch flushed the pending Alpha edit, so nothing was dropped.
    expect(promptBox().value).toBe('Beta v1')
  })

  test('closing settings right after an edit still persists it', async () => {
    const view = renderPage()
    await chooseProject('Alpha')

    fireEvent.change(promptBox(), { target: { value: 'Alpha last edit' } })
    act(() => {
      view.unmount()
    })

    expect(setSessionFolderPromptMock).toHaveBeenCalledWith('a', 'Alpha last edit')
  })

  test('editing another project leaves the default prompt and the active project alone', async () => {
    renderPage()
    await chooseProject('Beta')

    fireEvent.change(promptBox(), { target: { value: 'Beta project prompt' } })
    await waitFor(() => expect(setSessionFolderPromptMock).toHaveBeenCalled())

    expect(setSettingsMock).not.toHaveBeenCalled()
    expect(moveSessionMock).not.toHaveBeenCalled()
    // The default prompt is still what it was.
    await chooseProject('Default chat prompt')
    expect(defaultPromptBox().value).toBe('Global default prompt')
  })

  test('typing in the default prompt still writes the global setting', () => {
    renderPage()

    fireEvent.change(defaultPromptBox(), { target: { value: 'A new global default' } })

    expect(setSettingsMock).toHaveBeenCalledWith({ defaultPrompt: 'A new global default' })
    expect(setSessionFolderPromptMock).not.toHaveBeenCalled()
  })
})
