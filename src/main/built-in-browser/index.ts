import {
  BUILT_IN_BROWSER_CHANNELS,
  type BuiltInBrowserCall,
  type BuiltInBrowserViewRequest,
} from '@shared/built-in-browser'
import { BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron'
import { BLOCKED_SITE_DOMAINS_CHANNEL, blockedSiteDomains } from '@shared/blocked-sites'
import { BuiltInBrowserController } from './controller'
import { downloadLocationOf, removeDownloads } from './page-downloads'
import { SessionPages } from './session-pages'

// All conversation views use the same persistent website login profile and proxy.
export const builtInBrowser = new BuiltInBrowserController()

function hostOf(event: IpcMainInvokeEvent): BrowserWindow {
  const host = BrowserWindow.fromWebContents(event.sender)
  if (!host) throw new Error('Built-in browser requests must come from an app window')
  return host
}

export function registerBuiltInBrowserHandlers(): void {
  ipcMain.handle(BLOCKED_SITE_DOMAINS_CHANNEL, () => blockedSiteDomains(process.env.LUMINA_BROWSER_BLOCKED_DOMAINS))
  const owners = new Map<number, Map<string, SessionPages>>()
  /** Per renderer, draft conversation ids whose tabs were handed to a saved conversation. */
  const handedOff = new Map<number, Map<string, string>>()
  let clearingProfile: Promise<void> | undefined

  function validate(event: IpcMainInvokeEvent, sessionId: string): void {
    hostOf(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('A conversation is required for the built-in browser')
    }
  }

  /** A draft's id keeps reaching its pages after they were handed to the saved conversation. */
  function resolve(event: IpcMainInvokeEvent, sessionId: string): string {
    return handedOff.get(event.sender.id)?.get(sessionId) ?? sessionId
  }

  function pagesOf(event: IpcMainInvokeEvent, requestedId: string): SessionPages {
    validate(event, requestedId)
    const sessionId = resolve(event, requestedId)
    const sender = event.sender
    let sessions = owners.get(sender.id)
    if (!sessions) {
      sessions = new Map()
      owners.set(sender.id, sessions)
      const release = () => {
        sender.off('did-navigate', release)
        sender.off('destroyed', release)
        for (const pages of owners.get(sender.id)?.values() ?? []) pages.dispose()
        owners.delete(sender.id)
        handedOff.delete(sender.id)
      }
      sender.on('did-navigate', release)
      sender.on('destroyed', release)
    }
    let pages = sessions.get(sessionId)
    if (!pages) {
      // The owner listener releases all its pages together, including on renderer reload.
      pages = new SessionPages(sessionId, sender)
      sessions.set(sessionId, pages)
    }
    return pages
  }

  function usablePagesOf(event: IpcMainInvokeEvent, sessionId: string): SessionPages {
    if (clearingProfile) throw new Error('Browser data is being cleared. Try again when clearing finishes.')
    return pagesOf(event, sessionId)
  }

  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.request, (event, sessionId: string, call: BuiltInBrowserCall) =>
    usablePagesOf(event, sessionId).request(hostOf(event), event.sender.id, call)
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.endRun, (event, sessionId: string, runId: string) => {
    validate(event, sessionId)
    owners.get(event.sender.id)?.get(resolve(event, sessionId))?.endRun(runId)
  })
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.cancel, (event, sessionId: string, requestId: string) => {
    validate(event, sessionId)
    owners.get(event.sender.id)?.get(resolve(event, sessionId))?.cancel(event.sender.id, requestId)
  })
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.dispose, async (event, sessionId: string) => {
    validate(event, sessionId)
    // Session deletion applies across windows, unlike ordinary page operations.
    for (const sessions of owners.values()) {
      sessions.get(sessionId)?.dispose()
      sessions.delete(sessionId)
    }
    // The conversation's downloads go with it.
    await removeDownloads(downloadLocationOf(sessionId))
  })
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.getTabs, (event, sessionId: string) => pagesOf(event, sessionId).list())
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.openTab, (event, sessionId: string) =>
    usablePagesOf(event, sessionId).openTab()
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.closeTab, (event, sessionId: string, tabId: string) =>
    pagesOf(event, sessionId).closeTab(tabId)
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.navigate, (event, sessionId: string, tabId: string, url: string) =>
    usablePagesOf(event, sessionId).tab(tabId).navigate(hostOf(event), url)
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.goBack, (event, sessionId: string, tabId: string) =>
    usablePagesOf(event, sessionId).tab(tabId).goBack()
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.goForward, (event, sessionId: string, tabId: string) =>
    usablePagesOf(event, sessionId).tab(tabId).goForward()
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.reload, (event, sessionId: string, tabId: string) =>
    usablePagesOf(event, sessionId).tab(tabId).reload()
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.stop, (event, sessionId: string, tabId: string) =>
    pagesOf(event, sessionId).tab(tabId).stop()
  )
  ipcMain.handle(
    BUILT_IN_BROWSER_CHANNELS.setView,
    (event, sessionId: string, tabId: string, request: BuiltInBrowserViewRequest) => {
      validate(event, sessionId)
      const host = hostOf(event)
      const ownId = resolve(event, sessionId) === sessionId
      if (!request.visible) {
        const pages = owners.get(event.sender.id)?.get(resolve(event, sessionId))
        // A draft panel stepping away after the saved conversation placed the page leaves it shown.
        if (!pages || (!ownId && pages.placedByOwner)) return null
        return pages.setView(host, tabId, request)
      }
      const pages = pagesOf(event, sessionId)
      if (ownId) pages.placedByOwner = true
      // Showing one page hides every other page in the window in the same step, so switching
      // conversations never leaves a frame with no page or the previous conversation's page.
      for (const other of owners.get(event.sender.id)?.values() ?? []) {
        if (other !== pages) other.hideAll(host)
      }
      return pages.setView(host, tabId, request)
    }
  )
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.handOff, (event, sessionId: string, targetId: string) => {
    validate(event, sessionId)
    if (typeof targetId !== 'string' || !targetId.trim() || targetId === sessionId) return false
    const sessions = owners.get(event.sender.id)
    const pages = sessions?.get(sessionId)
    if (!sessions || !pages?.hasTabs()) return false
    const existing = sessions.get(targetId)
    // A saved conversation that already has pages of its own keeps them; the draft's close as usual.
    if (existing?.hasTabs()) return false
    existing?.dispose()
    sessions.delete(sessionId)
    sessions.set(targetId, pages)
    let aliases = handedOff.get(event.sender.id)
    if (!aliases) {
      aliases = new Map()
      handedOff.set(event.sender.id, aliases)
    }
    aliases.set(sessionId, targetId)
    pages.moveTo(targetId)
    return true
  })
  ipcMain.handle(BUILT_IN_BROWSER_CHANNELS.clearData, async (event, sessionId: string) => {
    validate(event, sessionId)
    if (clearingProfile) return clearingProfile
    // Close every page before clearing shared storage so running scripts cannot repopulate it.
    clearingProfile = Promise.resolve().then(async () => {
      for (const sessions of owners.values()) {
        for (const pages of sessions.values()) pages.closeAll()
      }
      await builtInBrowser.clearData()
    })
    try {
      await clearingProfile
    } finally {
      clearingProfile = undefined
    }
  })
}
