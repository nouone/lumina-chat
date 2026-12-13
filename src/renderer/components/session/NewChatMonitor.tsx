import { atom, useAtom, useSetAtom } from 'jotai'
import { useEffect, useRef } from 'react'
import { BuiltInBrowserView, useBuiltInBrowserTabs } from '@/components/chat/BuiltInBrowserPanel'
import { TerminalLowerSection } from '@/components/terminal/TerminalSection'
import type { BuiltInBrowser } from '@/platform/interfaces'
import { useTerminalStore } from '@/stores/terminalStore'
import { add as addToast } from '@/stores/toastActions'

// The new-chat route owns the draft provider and has no persisted session ID yet.
// Screen-local atoms: resetting them on unmount closes the panel on return visits.
export const draftMonitorUrlAtom = atom<string | undefined>(undefined)
export const openDraftMonitorAtom = atom<string | undefined>(undefined)
// New Chat opens the terminal panel in response to the sidebar Terminal button;
// it is never inherited from the previous conversation.
export const openDraftTerminalAtom = atom<boolean>(false)

/** Draft browsers whose monitor tab went to the saved conversation; their tab is not closed. */
const handedOff = new WeakSet<BuiltInBrowser>()

/**
 * Gives the draft's live monitor page to the conversation the draft was saved as, so the saved
 * chat shows the same page instead of closing it and loading the monitor again.
 */
export async function handOffDraftMonitor(browser: BuiltInBrowser | undefined | null, sessionId: string) {
  if (!browser?.handOff) return
  handedOff.add(browser)
  const moved = await browser.handOff(sessionId).catch(() => false)
  if (!moved) handedOff.delete(browser)
}

export function NewChatMonitor({ browser, url }: { browser: BuiltInBrowser | undefined | null; url?: string }) {
  const setOpen = useSetAtom(openDraftMonitorAtom)
  const [openDraftUrl] = useAtom(openDraftMonitorAtom)
  const [openDraftTerminal] = useAtom(openDraftTerminalAtom)
  const tabs = useBuiltInBrowserTabs(browser ?? undefined)
  const terminalMode = useTerminalStore((s) => s.mode)
  const ref = useRef<HTMLElement>(null)
  // The draft tab this screen owns, so a later pick (e.g. a provider page
  // segment) can navigate it instead of opening a second tab.
  const tabRef = useRef<string | undefined>(undefined)
  const openDraftUrlRef = useRef(openDraftUrl)
  openDraftUrlRef.current = openDraftUrl

  useEffect(() => {
    if (!browser || !url) return
    let cancelled = false
    void (async () => {
      const tabId = await browser.openTab()
      if (cancelled) {
        await browser.closeTab(tabId)
        return
      }
      tabRef.current = tabId
      await browser.tab(tabId).navigate(openDraftUrlRef.current ?? url)
    })().catch((error) => {
      if (!cancelled) {
        addToast(String(error))
        setOpen(undefined)
      }
    })
    return () => {
      cancelled = true
      if (tabRef.current && !handedOff.has(browser)) void browser.closeTab(tabRef.current).catch(() => {})
    }
  }, [browser, url, setOpen])

  // A new draft URL (e.g. a provider page segment picked from the sidebar)
  // moves the draft's tab to that page instead of piling up blank tabs.
  useEffect(() => {
    if (!browser || !openDraftUrl || !tabRef.current) return
    void browser.tab(tabRef.current).navigate(openDraftUrl).catch(() => {})
  }, [browser, openDraftUrl])

  // The panel renders only when the user opened the monitor or the terminal on
  // this screen; it is closed by default and never shows an empty panel.
  const tab = tabs?.tabs[0]
  const monitorVisible = Boolean(browser && url && openDraftUrl)
  const terminalVisible = Boolean(openDraftTerminal && terminalMode !== 'hidden')
  if (!monitorVisible && !terminalVisible) return null

  const onlyTerminal = terminalVisible && !monitorVisible

  return (
    <aside
      ref={ref}
      className={`flex h-full w-1/2 shrink-0 flex-col border-0 border-l border-solid border-chatbox-border-primary bg-chatbox-background-primary${onlyTerminal && terminalMode === 'collapsed' ? ' justify-end' : ''}`}
    >
      {/* Upper section: live monitor (optional) */}
      {monitorVisible && terminalMode !== 'maximized' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {tab?.url ? (
            <BuiltInBrowserView builtInBrowser={browser as BuiltInBrowser} tab={tab} />
          ) : (
            // Until the draft tab has a URL the browser view would paint its
            // empty secondary surface, which reads as a flash against the chat
            // background; keep the panel on the chat background instead.
            <div className="min-h-0 flex-1 bg-chatbox-background-primary" />
          )}
        </div>
      ) : null}
      {/* Lower section: global terminal — independent of the active conversation */}
      {terminalVisible ? (
        <TerminalLowerSection containerRef={ref} fill={onlyTerminal && terminalMode !== 'collapsed'} />
      ) : null}
    </aside>
  )
}
