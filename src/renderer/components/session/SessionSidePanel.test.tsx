// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { type BuiltInBrowserTabs, EMPTY_BUILT_IN_BROWSER_STATE } from '@shared/built-in-browser'
import type { SessionHeader } from '@shared/types'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rendererApplication } from '@/app/renderer-application'
import type { BuiltInBrowser } from '@/platform/interfaces'
import { DEFAULT_SESSION_PANEL, uiStore } from '@/stores/uiStore'
import {
  resetMonitorTabsForTests,
  SessionSidePanel,
  useBrowserTabPanelSync,
  usePersistedSessionEdit,
} from './SessionSidePanel'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/stores/toastActions', () => ({ add: vi.fn() }))
vi.mock('@/platform', () => ({ default: { openLink: vi.fn() } }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessionHooks: { useSessionThreads: () => ({ threads: [] }) },
    sessions: { updateSessionHeader: vi.fn(), setSessionSystemPrompt: vi.fn() },
  },
}))
vi.mock('@/stores/session/session-settings', () => ({
  useSessionMonitorUrl: () => 'http://localhost:8080/#monitor',
}))
vi.mock('@/stores/session/agent-mode', () => ({
  useSessionAgentMode: () => ({ value: 'off', locked: false, lockReason: null }),
}))
vi.mock('./SessionSettingsContent', () => ({ SessionSettingsContent: () => <div data-testid="settings-content" /> }))
vi.mock('./ThreadHistoryList', () => ({ default: () => <div data-testid="threads-content" /> }))
vi.mock('./SessionImagePanel', () => ({ SessionImagePanel: () => <div data-testid="image-content" /> }))
vi.mock('@/components/terminal/TerminalSection', () => ({ TerminalLowerSection: () => null }))
vi.mock('@/components/ui/tooltip', () => ({ AppTooltip: ({ children }: { children: ReactNode }) => children }))

const panel = () => uiStore.getState().sessionPanels.s1 ?? DEFAULT_SESSION_PANEL

describe('monitor tab creation for the conversation panel', () => {
  const session: SessionHeader = {
    id: 's1',
    name: 'Monitor chat',
    type: 'chat',
    settings: { temperature: 0.5 },
  }

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    resetMonitorTabsForTests()
  })

  function mockBrowser() {
    const openTab = vi.fn(() => Promise.resolve('t9'))
    const navigate = vi.fn(() => Promise.resolve())
    const browser = {
      sessionId: 's1',
      getTabs: vi.fn(() => Promise.resolve({ sessionId: 's1', tabs: [] })),
      openTab,
      tab: vi.fn(() => ({ navigate })),
      onTabsChange: vi.fn(() => () => {}),
      closeTab: vi.fn(),
      clearData: vi.fn(),
    } as unknown as BuiltInBrowser
    return { browser, openTab, navigate }
  }

  function renderPanel(browser: BuiltInBrowser) {
    return render(
      <MantineProvider>
        <SessionSidePanel session={session} builtInBrowser={browser} />
      </MantineProvider>
    )
  }

  it('creates the monitor tab when the panel sits on the web tab but no browser tab exists', async () => {
    uiStore.setState({ sessionPanels: { s1: { open: true, tab: 'web', webTab: 't1', unseenWebTabs: [] } } })
    const { browser, openTab, navigate } = mockBrowser()
    renderPanel(browser)
    await waitFor(() => expect(openTab).toHaveBeenCalledOnce())
    expect(navigate).toHaveBeenCalledWith('http://localhost:8080/#monitor')
    expect(browser.tab).toHaveBeenCalledWith('t9')
  })

  it('opens only one monitor tab across a StrictMode double effect and a remount', async () => {
    uiStore.setState({ sessionPanels: { s1: { open: true, tab: 'web', webTab: 't1', unseenWebTabs: [] } } })
    const { browser, openTab } = mockBrowser()
    const first = render(
      <StrictMode>
        <MantineProvider>
          <SessionSidePanel session={session} builtInBrowser={browser} />
        </MantineProvider>
      </StrictMode>
    )
    await waitFor(() => expect(openTab).toHaveBeenCalledOnce())
    first.unmount()
    // The new tab never loaded (still empty): a remount reuses it rather than opening another.
    vi.mocked(browser.getTabs).mockResolvedValue({
      sessionId: 's1',
      tabs: [{ ...EMPTY_BUILT_IN_BROWSER_STATE, id: 't9' }],
    })
    renderPanel(browser)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(openTab).toHaveBeenCalledOnce()
  })

  it('re-navigates a remembered monitor tab that never got its page', async () => {
    uiStore.setState({ sessionPanels: { s1: { open: true, tab: 'web', webTab: 't1', unseenWebTabs: [] } } })
    const { browser, openTab, navigate } = mockBrowser()
    vi.mocked(browser.getTabs).mockResolvedValue({ sessionId: 's1', tabs: [] })
    const first = renderPanel(browser)
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce())
    first.unmount()
    vi.mocked(browser.getTabs).mockResolvedValue({
      sessionId: 's1',
      tabs: [{ ...EMPTY_BUILT_IN_BROWSER_STATE, id: 't9' }],
    })
    renderPanel(browser)
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2))
    expect(openTab).toHaveBeenCalledOnce()
  })

  it('does not create a monitor tab when the panel is on Conversation Settings', async () => {
    uiStore.setState({ sessionPanels: { s1: { open: true, tab: 'settings', unseenWebTabs: [] } } })
    const { browser, openTab } = mockBrowser()
    renderPanel(browser)
    await waitFor(() => expect(browser.getTabs).toHaveBeenCalled())
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(openTab).not.toHaveBeenCalled()
  })
})

function tabs(entries: Array<[string, boolean]>): BuiltInBrowserTabs {
  return {
    sessionId: 's1',
    tabs: entries.map(([id, reading]) => ({
      ...EMPTY_BUILT_IN_BROWSER_STATE,
      id,
      url: `https://${id}.example/`,
      reading,
    })),
  }
}

describe('browser tabs in the conversation panel', () => {
  beforeEach(() => {
    uiStore.setState({ sessionPanels: {} })
  })

  it('opens the panel on a tab that starts reading, and keeps it closed while another tab is still reading', () => {
    const { rerender } = renderHook(({ state }) => useBrowserTabPanelSync('s1', state), {
      initialProps: { state: tabs([['t1', true]]) },
    })
    expect(panel()).toMatchObject({ open: true, tab: 'web', webTab: 't1' })

    rerender({
      state: tabs([
        ['t1', true],
        ['t2', true],
      ]),
    })
    expect(panel()).toMatchObject({ webTab: 't1', unseenWebTabs: ['t2'] })

    uiStore.getState().closeSessionPanel('s1')
    rerender({
      state: tabs([
        ['t1', false],
        ['t2', true],
      ]),
    })
    expect(panel().open).toBe(false)

    rerender({
      state: tabs([
        ['t1', true],
        ['t2', true],
      ]),
    })
    expect(panel()).toMatchObject({ open: true, webTab: 't1' })
  })

  it('moves to the neighbouring tab when the shown tab closes and treats it as seen', () => {
    const { rerender } = renderHook(({ state }) => useBrowserTabPanelSync('s1', state), {
      initialProps: {
        state: tabs([
          ['t1', true],
          ['t2', false],
        ]),
      },
    })
    rerender({
      state: tabs([
        ['t1', false],
        ['t2', true],
      ]),
    })
    expect(panel()).toMatchObject({ webTab: 't1', unseenWebTabs: ['t2'] })

    rerender({ state: tabs([['t2', false]]) })
    expect(panel()).toMatchObject({ tab: 'web', webTab: 't2', unseenWebTabs: [] })

    rerender({ state: tabs([]) })
    expect(panel()).toMatchObject({ tab: 'settings', webTab: undefined })
  })
})

describe('conversation settings edits', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const session: SessionHeader = {
    id: 's1',
    name: 'Pricing',
    type: 'chat',
    settings: { temperature: 0.3, topP: 0.9 },
  }

  it('commits header fields and system prompts through their row commands', async () => {
    const updateHeader = vi.spyOn(rendererApplication.sessions, 'updateSessionHeader').mockResolvedValue(session)
    const setPrompt = vi.spyOn(rendererApplication.sessions, 'setSessionSystemPrompt').mockResolvedValue(session)
    const { result } = renderHook(() => usePersistedSessionEdit(session))

    await result.current({ settings: { temperature: undefined, stream: false }, name: ' Plans ' })
    expect(setPrompt).not.toHaveBeenCalled()
    const headerUpdater = updateHeader.mock.calls[0][1] as (header: SessionHeader) => SessionHeader
    expect(headerUpdater(session)).toEqual({ ...session, name: 'Plans', settings: { topP: 0.9, stream: false } })

    await result.current({ systemPrompt: ' Answer in French. ' })
    expect(updateHeader).toHaveBeenCalledTimes(1)
    expect(setPrompt).toHaveBeenCalledWith('s1', 'Answer in French.')

    await result.current({ name: 'French', systemPrompt: 'Translate.' })
    expect(updateHeader).toHaveBeenCalledTimes(2)
    expect(setPrompt).toHaveBeenLastCalledWith('s1', 'Translate.')
  })

  it('propagates a failed header save to the settings controls', async () => {
    vi.spyOn(rendererApplication.sessions, 'updateSessionHeader').mockRejectedValue(new Error('Disk full'))
    const { result } = renderHook(() => usePersistedSessionEdit(session))
    await expect(result.current({ settings: { stream: false } })).rejects.toThrow('Disk full')
  })
})
