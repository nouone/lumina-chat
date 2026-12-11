import { resolveSessionMode } from '@chatbox/core/session/mode-policy'
import { Loader, Text } from '@mantine/core'
import { AutomationAdjacentAttr, TestId } from '@shared/automation/testids'
import { BUILT_IN_BROWSER_MAX_TABS, type BuiltInBrowserTabs } from '@shared/built-in-browser'
import type { SessionHeader } from '@shared/types'
import {
  IconAdjustmentsHorizontal,
  IconHistory,
  IconPhoto,
  IconPlus,
  type IconProps,
  IconWorld,
  IconX,
} from '@tabler/icons-react'
import clsx from 'clsx'
import {
  type ElementType,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react'
import { useTranslation } from 'react-i18next'
import { rendererApplication } from '@/app/renderer-application'
import { BuiltInBrowserView, useBuiltInBrowserTabs } from '@/components/chat/BuiltInBrowserPanel'
import { ICON_SIZE, ICON_STROKE_WIDTH, IconButton } from '@/components/common/IconButton'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { SettingsDensityProvider } from '@/components/settings/SettingsLayout'
import { TerminalLowerSection } from '@/components/terminal/TerminalSection'
import { AppTooltip as Tooltip } from '@/components/ui/tooltip'
import type { BuiltInBrowser } from '@/platform/interfaces'
import { useSessionAgentMode } from '@/stores/session/agent-mode'
import { useSessionMonitorUrl } from '@/stores/session/session-settings'
import { useTerminalStore } from '@/stores/terminalStore'
import * as toastActions from '@/stores/toastActions'
import { DEFAULT_SESSION_PANEL, type SessionPanelTab, uiStore, useUIStore } from '@/stores/uiStore'
import { SessionImagePanel } from './SessionImagePanel'
import { SessionSettingsContent } from './SessionSettingsContent'
import { applySessionEdit, type SessionEdit } from './session-edit'
import ThreadHistoryList from './ThreadHistoryList'

export const SESSION_PANEL_MIN_WIDTH = 320

function reportPanelError(error: unknown): undefined {
  toastActions.add(error instanceof Error ? error.message : String(error))
  return undefined
}
const SESSION_PANEL_MAX_RATIO = 0.7

/**
 * Applies conversation settings edits to the stored session right away. Hosts render one instance
 * per conversation, so every edit lands in the conversation it was typed in.
 */
export function usePersistedSessionEdit(session: SessionHeader) {
  const sessionRef = useRef(session)
  sessionRef.current = session
  return useCallback(async (edit: SessionEdit) => {
    const current = sessionRef.current
    const { systemPrompt, ...headerEdit } = edit
    const writes: Promise<unknown>[] = []
    if (systemPrompt !== undefined) {
      writes.push(rendererApplication.sessions.setSessionSystemPrompt(current.id, systemPrompt.trim()))
    }
    if (Object.keys(headerEdit).length > 0) {
      writes.push(
        rendererApplication.sessions.updateSessionHeader(current.id, (stored) => {
          if (!stored) throw new Error('Session not found')
          return applySessionEdit(stored, headerEdit)
        })
      )
    }
    await Promise.all(writes)
  }, [])
}

export function useSessionPanel(sessionId: string) {
  return useUIStore((s) => s.sessionPanels[sessionId] ?? DEFAULT_SESSION_PANEL)
}

/** Shows another panel tab; `webTab` picks the browser tab of the `web` tab. */
export function showSessionPanelTab(sessionId: string, tab: SessionPanelTab, webTab?: string) {
  uiStore.getState().openSessionPanel(sessionId, tab, webTab)
}

/** Closes the panel or sheet; fields being edited apply their text as they unmount. */
export function closeSessionPanel(sessionId: string) {
  uiStore.getState().closeSessionPanel(sessionId)
}

/** Toggles the panel on its last tab; ⌘\ / Ctrl+\ does the same from anywhere in the conversation. */
export function toggleSessionPanel(sessionId: string) {
  // A chat open through inheritance has no entry; the app-wide flag decides.
  const state = uiStore.getState()
  if (state.sessionPanels[sessionId]?.open ?? state.lastMonitorOpen) closeSessionPanel(sessionId)
  else state.openSessionPanel(sessionId)
}

function PanelTab({
  icon,
  label,
  active,
  pinned,
  status,
  onSelect,
  onClose,
  testId,
  browserTabId,
}: {
  icon: ElementType<IconProps>
  label: string
  active: boolean
  pinned?: boolean
  status?: 'loading' | 'unseen'
  onSelect: () => void
  onClose?: () => void
  testId?: string
  browserTabId?: string
}) {
  const { t } = useTranslation()
  const tab = (
    <div
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      aria-label={label}
      data-testid={testId}
      {...(browserTabId ? { [AutomationAdjacentAttr.browserTabId]: browserTabId } : {})}
      data-active={active || undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect()
        }
      }}
      className={clsx(
        'group/tab relative flex h-8 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md border border-solid outline-none focus-visible:ring-2 focus-visible:ring-chatbox-border-brand',
        pinned ? 'w-8 justify-center' : 'min-w-[72px] max-w-[min(200px,100%)] ps-2 pe-1',
        active
          ? 'border-chatbox-border-primary bg-chatbox-background-primary text-chatbox-tint-primary'
          : 'border-transparent text-chatbox-tint-secondary hover:bg-chatbox-background-gray-secondary'
      )}
    >
      <span className="relative flex shrink-0">
        <ScalableIcon icon={icon} size={ICON_SIZE.inline} strokeWidth={ICON_STROKE_WIDTH} />
      </span>
      {!pinned && (
        <Text span fz={12} fw={active ? 500 : 400} truncate className="min-w-0 flex-1 !text-inherit">
          {label}
        </Text>
      )}
      {status === 'loading' && <Loader size={10} color="chatbox-brand" className="shrink-0" />}
      {status === 'unseen' && (
        <span
          className="size-1.5 shrink-0 rounded-full bg-chatbox-tint-brand"
          aria-label={t('New activity') ?? undefined}
        />
      )}
      {onClose && (
        <IconButton
          icon={IconX}
          iconSize={12}
          className={clsx('!size-5 !min-h-5 !min-w-5', active ? '' : 'invisible group-hover/tab:visible')}
          aria-label={t('Close tab')}
          onClick={(event) => {
            event.stopPropagation()
            onClose()
          }}
        />
      )}
    </div>
  )
  return pinned ? (
    <Tooltip label={label} withArrow>
      {tab}
    </Tooltip>
  ) : (
    tab
  )
}

function useResizeHandle(container: React.RefObject<HTMLElement>) {
  const setWidth = useUIStore((s) => s.setSessionPanelWidth)
  return (event: PointerEvent<HTMLDivElement>) => {
    const panel = container.current
    const parent = panel?.parentElement
    if (!panel || !parent) return
    event.preventDefault()
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const right = panel.getBoundingClientRect().right
    const max = parent.getBoundingClientRect().width * SESSION_PANEL_MAX_RATIO
    const onMove = (move: globalThis.PointerEvent) => {
      setWidth(Math.round(Math.min(max, Math.max(SESSION_PANEL_MIN_WIDTH, right - move.clientX))))
    }
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  }
}

/**
 * Conversation side panel: pinned tools (conversation settings, thread history) on the left of
 * the tab strip and content tabs (the built-in browser's pages) after them. A page the model
 * starts reading opens the panel when it is closed and otherwise waits in its tab with a status
 * mark, without taking the user's tab away. The terminal is a global, independently sized lower
 * section of the same panel.
 */
export function SessionSidePanel({
  session,
  builtInBrowser,
}: {
  session: SessionHeader
  builtInBrowser?: BuiltInBrowser
}) {
  return builtInBrowser ? (
    <BrowserBackedSessionPanel session={session} builtInBrowser={builtInBrowser} />
  ) : (
    <SessionPanelHost session={session} />
  )
}

function BrowserBackedSessionPanel({
  session,
  builtInBrowser,
}: {
  session: SessionHeader
  builtInBrowser: BuiltInBrowser
}) {
  const browserTabs = useBuiltInBrowserTabs(builtInBrowser)
  return <SessionPanelHost session={session} builtInBrowser={builtInBrowser} browserTabs={browserTabs} />
}

/**
 * Keeps the panel in step with the conversation's browser tabs: a tab that starts reading is
 * brought forward (or marked unseen), and a tab that closes leaves the panel.
 */
export function useBrowserTabPanelSync(sessionId: string, browserTabs: BuiltInBrowserTabs | undefined) {
  const readingKey = browserTabs?.tabs
    .filter((tab) => tab.reading)
    .map((tab) => tab.id)
    .join(' ')
  const tabsKey = browserTabs?.tabs.map((tab) => tab.id).join(' ')
  const previousTabs = useRef<string[]>([])
  const previousReading = useRef<string[]>([])

  // Only a tab that starts reading is revealed; one still reading when another finishes is not.
  useEffect(() => {
    const reading = readingKey ? readingKey.split(' ') : []
    for (const id of reading) {
      if (!previousReading.current.includes(id)) uiStore.getState().revealSessionWebTab(sessionId, id)
    }
    previousReading.current = reading
  }, [readingKey, sessionId])

  // A tab closed by the user, by clearing browser data or by the main process leaves the panel.
  useEffect(() => {
    const current = tabsKey ? tabsKey.split(' ') : []
    for (const [index, id] of previousTabs.current.entries()) {
      if (current.includes(id)) continue
      const neighbour = current[Math.min(index, current.length - 1)]
      uiStore.getState().forgetSessionWebTab(sessionId, id, neighbour)
    }
    previousTabs.current = current
  }, [tabsKey, sessionId])
}

function SessionPanelHost({
  session,
  builtInBrowser,
  browserTabs,
}: {
  session: SessionHeader
  builtInBrowser?: BuiltInBrowser
  browserTabs?: BuiltInBrowserTabs
}) {
  // A chat the panel was never opened or closed on follows the app-wide last
  // monitor state instead of its own (there is none).
  const open = useUIStore((s) => s.sessionPanels[session.id]?.open ?? s.lastMonitorOpen)
  useBrowserTabPanelSync(session.id, browserTabs)

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === '\\') {
        event.preventDefault()
        toggleSessionPanel(session.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [session.id])

  if (!open) return null
  return <OpenSessionPanel session={session} builtInBrowser={builtInBrowser} browserTabs={browserTabs} />
}

/**
 * Whether a tab's address is the monitor page. Engines often redirect the
 * configured address (trailing slash, index page, #route), so an exact string
 * match would never find the tab: same origin and the same path, or a path
 * below it, counts.
 */
function isMonitorAddress(pageUrl: string, monitorUrl: string): boolean {
  if (!pageUrl || !monitorUrl) return false
  if (pageUrl === monitorUrl) return true
  try {
    const page = new URL(pageUrl)
    const monitor = new URL(monitorUrl)
    if (page.origin !== monitor.origin) return false
    const trim = (path: string) => path.replace(/\/(index\.html?)?$/i, '')
    const pagePath = trim(page.pathname)
    const monitorPath = trim(monitor.pathname)
    const samePath = pagePath === monitorPath || (monitorPath !== '' && pagePath.startsWith(`${monitorPath}/`))
    if (!samePath) return false
    // Hash-routed UIs (e.g. http://host/#monitor) put the page in the hash.
    if (!monitor.hash) return true
    return page.hash === monitor.hash || page.hash.startsWith(`${monitor.hash}/`)
  } catch {
    return false
  }
}

/*
 * The monitor tab each chat created, and creations still in flight, keyed by
 * session and monitor address. Module level so a StrictMode double effect or a
 * remount (switching chats and back) reuses the same tab instead of opening
 * another one, and so a tab still loading (empty url) is still recognised.
 */
const monitorTabIds = new Map<string, string>()
const monitorTabCreations = new Map<string, Promise<string | undefined>>()
const monitorTabListeners = new Set<() => void>()

function setMonitorTabId(key: string, id: string): void {
  if (monitorTabIds.get(key) === id) return
  monitorTabIds.set(key, id)
  for (const listener of monitorTabListeners) listener()
}

function subscribeMonitorTabs(listener: () => void): () => void {
  monitorTabListeners.add(listener)
  return () => monitorTabListeners.delete(listener)
}

/** Test-only: forget remembered and in-flight monitor tabs between cases. */
export function resetMonitorTabsForTests(): void {
  monitorTabIds.clear()
  monitorTabCreations.clear()
}

function useMonitorTabId(key: string): string | undefined {
  return useSyncExternalStore(subscribeMonitorTabs, () => monitorTabIds.get(key))
}

/** Panel tab keys: the pinned tools, then `web:<browser tab id>` for each page. */
type PanelTabKey = 'settings' | 'threads' | 'image' | `web:${string}`

function OpenSessionPanel({
  session,
  builtInBrowser,
  browserTabs,
}: {
  session: SessionHeader
  builtInBrowser?: BuiltInBrowser
  browserTabs?: BuiltInBrowserTabs
}) {
  const { t } = useTranslation()
  const panel = useSessionPanel(session.id)
  // True until the user opens or closes the panel in this chat; the chat then
  // has explicit state and stops following the app-wide last monitor state.
  const inherited = useUIStore((s) => s.sessionPanels[session.id] === undefined)
  const width = useUIStore((s) => s.sessionPanelWidth)
  const ref = useRef<HTMLElement>(null)
  const tabStripRef = useRef<HTMLDivElement>(null)
  const startResize = useResizeHandle(ref)
  const mode = resolveSessionMode(useSessionAgentMode(session.id).value)
  const threadQuery = rendererApplication.sessionHooks.useSessionThreads(session.id)
  const onEdit = usePersistedSessionEdit(session)
  const showThreads = mode === 'chat' || threadQuery.threads.length > 1
  const pages = builtInBrowser ? (browserTabs?.tabs ?? []) : []

  const terminalMode = useTerminalStore((s) => s.mode)

  const imageRecordId = panel.imageRecordId
  const tabs: PanelTabKey[] = [
    'settings',
    ...(showThreads ? (['threads'] as const) : []),
    ...(imageRecordId ? (['image'] as const) : []),
    ...pages.map((page) => `web:${page.id}` as const),
  ]
  const requested: PanelTabKey = panel.tab === 'web' ? `web:${panel.webTab ?? ''}` : panel.tab
  // Until the first tab list arrives, a web tab the panel was on stays chosen instead of falling back.
  const loadingPages = Boolean(builtInBrowser) && !browserTabs && panel.tab === 'web'
  // The monitor is ONE tab reused by url: the sidebar's Monitor button opens
  // the same one. Browsers are per conversation, so each chat shows its own
  // instance of that single tab. Without a browser (small screens, engines
  // without one) there is nothing to carry over and it is skipped.
  const sessionMonitorUrl = useSessionMonitorUrl(session.id) ?? ''
  const monitorKey = `${session.id}|${sessionMonitorUrl}`
  const rememberedMonitorTab = useMonitorTabId(monitorKey)
  const monitorPage = sessionMonitorUrl
    ? (pages.find((page) => page.id === rememberedMonitorTab) ??
      pages.find((page) => isMonitorAddress(page.url, sessionMonitorUrl)))
    : undefined
  // A chat that shows the monitor as its view gets the monitor tab created when
  // it is missing (tab list still arriving, or the one-time creation in flight);
  // until then the body stays blank instead of falling back to Conversation
  // Settings. That covers an inherited chat (no explicit panel state), which
  // defaults to the monitor, and a chat whose panel already sits on the web tab,
  // whose browser tab may not exist after a restart. A chat with no monitor URL
  // has nothing to carry over and keeps the Settings fallback.
  const inheritedMonitorView = inherited && Boolean(sessionMonitorUrl)
  const monitorViewWanted = Boolean(sessionMonitorUrl) && (inheritedMonitorView || panel.tab === 'web')
  const monitorPending = monitorViewWanted && !monitorPage
  const requestedValid = tabs.includes(requested) || loadingPages
  const activeTab: PanelTabKey = inheritedMonitorView
    ? monitorPage
      ? `web:${monitorPage.id}`
      : 'settings'
    : requestedValid
      ? requested
      : monitorPage
        ? `web:${monitorPage.id}`
        : 'settings'
  const activePage = pages.find((page) => activeTab === `web:${page.id}`)

  // A chat that wants the monitor view but has no monitor tab yet gets one — but
  // only when its tab list has fully arrived, so the existing-tab search below
  // never races an empty list into a duplicate. The search reuses the tab the
  // sidebar monitor opened.
  const monitorReady = Boolean(builtInBrowser) && Boolean(browserTabs)
  const monitorUrlExists = Boolean(monitorPage)
  useEffect(() => {
    if (!monitorViewWanted || !builtInBrowser || !sessionMonitorUrl || !monitorReady || monitorUrlExists) return
    // One creation per chat and address, shared by every effect run. Once a tab
    // is opened it is always navigated: abandoning it on cleanup is what left
    // blank "New tab"s behind.
    if (monitorTabCreations.has(monitorKey)) return
    const creation = (async () => {
      const tabs = (await builtInBrowser.getTabs().catch(() => null))?.tabs ?? []
      const remembered = monitorTabIds.get(monitorKey)
      const existing =
        tabs.find((tab) => tab.id === remembered) ?? tabs.find((tab) => isMonitorAddress(tab.url, sessionMonitorUrl))
      if (existing) {
        // A remembered tab that never got its page (navigation failed or was
        // never sent) is navigated again instead of opening yet another tab.
        if (!existing.url && !existing.loading) {
          await builtInBrowser.tab(existing.id).navigate(sessionMonitorUrl).catch(reportPanelError)
        }
        return existing.id
      }
      const id = await builtInBrowser.openTab().catch(reportPanelError)
      if (!id) return undefined
      setMonitorTabId(monitorKey, id)
      await builtInBrowser.tab(id).navigate(sessionMonitorUrl).catch(reportPanelError)
      return id
    })()
    monitorTabCreations.set(monitorKey, creation)
    void creation.then((id) => {
      if (id) setMonitorTabId(monitorKey, id)
      monitorTabCreations.delete(monitorKey)
    })
  }, [monitorViewWanted, builtInBrowser, sessionMonitorUrl, monitorReady, monitorUrlExists, monitorKey])

  useLayoutEffect(() => {
    const strip = tabStripRef.current
    if (!strip) return
    const revealActiveTab = () => {
      strip
        .querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    revealActiveTab()
    const observer = new ResizeObserver(revealActiveTab)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [activeTab, activePage?.title, activePage?.url, pages.length])

  useEffect(() => {
    const strip = tabStripRef.current
    if (!strip) return
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
      const previous = strip.scrollLeft
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1)
      strip.scrollLeft += delta
      if (strip.scrollLeft !== previous) event.preventDefault()
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => strip.removeEventListener('wheel', onWheel)
  }, [])

  const show = (key: PanelTabKey) => {
    if (key === 'settings' || key === 'threads' || key === 'image') showSessionPanelTab(session.id, key)
    else showSessionPanelTab(session.id, 'web', key.slice('web:'.length))
  }

  const openPage = async () => {
    if (!builtInBrowser) return
    const id = await builtInBrowser.openTab().catch(reportPanelError)
    if (id) showSessionPanelTab(session.id, 'web', id)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey && event.key === 'Tab') {
      event.preventDefault()
      // Ctrl+Tab elsewhere switches conversations; inside the panel it only switches tabs.
      event.stopPropagation()
      const index = tabs.indexOf(activeTab)
      show(tabs[(index + (event.shiftKey ? tabs.length - 1 : 1)) % tabs.length])
    }
  }

  return (
    <aside
      ref={ref}
      data-testid={TestId.sessionPanel.root}
      aria-label={t('Conversation panel') ?? undefined}
      className="relative flex h-full shrink-0 flex-col border-0 border-l border-solid border-chatbox-border-primary bg-chatbox-background-primary"
      style={{
        width: width ?? 'min(560px, 45%)',
        minWidth: SESSION_PANEL_MIN_WIDTH,
        maxWidth: `${SESSION_PANEL_MAX_RATIO * 100}%`,
      }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('Resize panel') ?? undefined}
        onPointerDown={startResize}
        onDoubleClick={() => uiStore.getState().setSessionPanelWidth(null)}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-chatbox-background-brand-secondary"
      />

      {/* Upper section: existing tools and content */}
      {terminalMode !== 'maximized' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            role="tablist"
            aria-label={t('Conversation panel') ?? undefined}
            className="flex h-10 shrink-0 items-center gap-1 border-0 border-b border-solid border-chatbox-border-primary bg-chatbox-background-secondary px-1.5"
            onKeyDown={onKeyDown}
          >
            <PanelTab
              pinned
              icon={IconAdjustmentsHorizontal}
              label={t('Conversation Settings')}
              active={!monitorPending && activeTab === 'settings'}
              onSelect={() => showSessionPanelTab(session.id, 'settings')}
              testId={TestId.sessionPanel.tabSettings}
            />
            {showThreads && (
              <PanelTab
                pinned
                icon={IconHistory}
                label={t('Thread History')}
                active={activeTab === 'threads'}
                onSelect={() => showSessionPanelTab(session.id, 'threads')}
                testId={TestId.sessionPanel.tabThreads}
              />
            )}
            {imageRecordId && (
              <PanelTab
                pinned
                icon={IconPhoto}
                label={t('Image')}
                active={!monitorPending && activeTab === 'image'}
                onSelect={() => showSessionPanelTab(session.id, 'image')}
              />
            )}
            {pages.length > 0 && <span className="mx-0.5 h-4 w-px shrink-0 bg-chatbox-border-primary" aria-hidden />}
            <div
              ref={tabStripRef}
              className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:thin]"
            >
              {pages.map((page) => {
                const key = `web:${page.id}` as const
                const active = !monitorPending && activeTab === key
                return (
                  <PanelTab
                    key={page.id}
                    icon={IconWorld}
                    label={page.title || page.url || t('New tab')}
                    active={active}
                    status={
                      page.reading || (!active && page.loading)
                        ? 'loading'
                        : panel.unseenWebTabs.includes(page.id)
                          ? 'unseen'
                          : undefined
                    }
                    onSelect={() => show(key)}
                    onClose={() => void builtInBrowser?.closeTab(page.id).catch(reportPanelError)}
                    testId={TestId.sessionPanel.tabWeb}
                    browserTabId={page.id}
                  />
                )
              })}
            </div>
            {builtInBrowser && pages.length < BUILT_IN_BROWSER_MAX_TABS && (
              <IconButton
                icon={IconPlus}
                iconSize={ICON_SIZE.inline}
                className="shrink-0"
                aria-label={t('New tab')}
                data-testid={TestId.sessionPanel.newWebTab}
                onClick={() => void openPage()}
              />
            )}
            <IconButton
              icon={IconX}
              iconSize={ICON_SIZE.inline}
              className="shrink-0"
              aria-label={t('Close panel')}
              data-testid={TestId.sessionPanel.close}
              onClick={() => {
                // Closing affects this chat only, the same as the second click
                // on the sidebar Monitor button; closeSessionPanel also updates
                // the app-wide last monitor state.
                closeSessionPanel(session.id)
              }}
            />
          </div>
          {activePage && builtInBrowser ? (
            <BuiltInBrowserView key={activePage.id} builtInBrowser={builtInBrowser} tab={activePage} />
          ) : loadingPages || monitorPending ? (
            <div className="min-h-0 flex-1" role="tabpanel" />
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3" role="tabpanel">
              {activeTab === 'threads' ? (
                <ThreadHistoryList session={session} />
              ) : activeTab === 'image' && imageRecordId ? (
                <SessionImagePanel sessionId={session.id} recordId={imageRecordId} />
              ) : (
                <SettingsDensityProvider density="compact">
                  <SessionSettingsContent session={session} mode={mode} onEdit={onEdit} />
                </SettingsDensityProvider>
              )}
            </div>
          )}
        </div>
      )}

      {/* Lower section: global terminal */}
      <TerminalLowerSection containerRef={ref} />
    </aside>
  )
}
