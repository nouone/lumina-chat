import { app, ipcMain, type WebContents } from 'electron'
import Store from 'electron-store'
import path from 'node:path'
import { domainToASCII } from 'node:url'
import { blockedSiteDomains, BLOCKED_SITE_DOMAINS_CHANNEL, DEFAULT_BLOCKED_DOMAINS, isBlockedSiteUrl } from '@shared/tool-policy'
import { DEFAULT_ALWAYS_ASK_COMMANDS, SAFETY_LIST_KEYS, SAFETY_LISTS_CHANNEL, SAFETY_SETTINGS_FILE, type SafetyListKey, type SafetyListRequest, type SafetyLists, type SafetyListSnapshot } from '@shared/safety-lists'
import { assertToolPathAllowed, isProtectedPathError } from './tool-protected-paths'
import { getLogger } from './util'

const logger = getLogger('safety-lists')
const emptyLists: SafetyLists = { blockedSites: [], protectedFolders: [], alwaysAskCommands: [] }
let store: Store<{ user: SafetyLists }> | undefined
let entries: SafetyLists | undefined

function normalizeEntry(list: SafetyListKey, raw: string): string {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw) || raw.length > 1024) throw new Error('Invalid safety list entry.')
  const value = raw.trim()
  if (!value) throw new Error('Enter a safety list value.')
  if (list === 'blockedSites') {
    const hostname = domainToASCII(value.toLowerCase().replace(/\.$/, ''))
    const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    if (!new RegExp(`^${label}(?:\\.${label})*$`).test(hostname) || /[^\p{L}\p{N}\p{M}.-]/u.test(value)) {
      throw new Error('Enter a hostname without a URL, port, or wildcard.')
    }
    return hostname
  }
  if (list === 'protectedFolders') {
    if (!path.isAbsolute(value)) throw new Error('Enter an absolute folder path.')
    return path.resolve(value)
  }
  return value.toLowerCase().replace(/\s+/g, ' ')
}

function userEntries(): SafetyLists {
  if (entries) return entries
  store ??= new Store<{ user: SafetyLists }>({ name: SAFETY_SETTINGS_FILE.replace(/\.json$/, '') })
  const saved = store.get('user', emptyLists)
  entries = {
    blockedSites: saved.blockedSites.map((entry) => normalizeEntry('blockedSites', entry)),
    protectedFolders: saved.protectedFolders.map((entry) => normalizeEntry('protectedFolders', entry)),
    alwaysAskCommands: saved.alwaysAskCommands.map((entry) => normalizeEntry('alwaysAskCommands', entry)),
  }
  return entries
}

function defaultProtectedFolders(profile = app.getPath('userData')): string[] {
  const appData = process.env.APPDATA
  return [profile, ...(appData ? ['Wao', 'Lumina Chat', 'xyz.chatboxapp.ce'].map((name) => path.join(appData, name)) : [])]
}

export function effectiveBlockedSites(): readonly string[] {
  return [...new Set([...blockedSiteDomains(process.env.LUMINA_BROWSER_BLOCKED_DOMAINS), ...userEntries().blockedSites])]
}

export function effectiveProtectedFolders(profile?: string): readonly string[] {
  return [...new Set([...defaultProtectedFolders(profile), ...userEntries().protectedFolders])]
}

/** The effective lists main-host admission reads; never supplied by a renderer. */
export function effectiveSafetyLists(): SafetyLists {
  return {
    blockedSites: [...effectiveBlockedSites()],
    protectedFolders: [...effectiveProtectedFolders()],
    alwaysAskCommands: [...new Set([...DEFAULT_ALWAYS_ASK_COMMANDS, ...userEntries().alwaysAskCommands])],
  }
}

function settingsSnapshot(): SafetyListSnapshot {
  const user = userEntries()
  return {
    defaults: { blockedSites: DEFAULT_BLOCKED_DOMAINS, protectedFolders: defaultProtectedFolders(), alwaysAskCommands: DEFAULT_ALWAYS_ASK_COMMANDS },
    user,
    effective: {
      blockedSites: effectiveBlockedSites(),
      protectedFolders: effectiveProtectedFolders(),
      alwaysAskCommands: [...new Set([...DEFAULT_ALWAYS_ASK_COMMANDS, ...user.alwaysAskCommands])],
    },
  }
}

function handleRequest(request: SafetyListRequest): SafetyListSnapshot | { blocked: boolean } {
  switch (request?.action) {
    case 'list':
      return settingsSnapshot()
    case 'testUrl':
      return { blocked: isBlockedSiteUrl(new URL(request.value).href, effectiveBlockedSites()) }
    case 'testPath':
      try {
        assertToolPathAllowed(normalizeEntry('protectedFolders', request.value), effectiveProtectedFolders())
        return { blocked: false }
      } catch (error) {
        if (isProtectedPathError(error)) return { blocked: true }
        throw error
      }
    case 'add':
    case 'remove': {
      const { list, action } = request
      if (!SAFETY_LIST_KEYS.includes(list)) throw new Error('Invalid safety list.')
      const entry = normalizeEntry(list, request.entry)
      const current = userEntries()
      const existing = current[list]
      const same = (item: string) => item === entry || (list === 'protectedFolders' && process.platform === 'win32' && item.toLowerCase() === entry.toLowerCase())
      if (action === 'add' ? !existing.some(same) : existing.some(same)) {
        if (action === 'add' && existing.length >= 1000) throw new Error('This safety list is full.')
        const updated = { ...current, [list]: action === 'add' ? [...existing, entry] : existing.filter((item) => !same(item)) }
        store!.set('user', updated)
        entries = updated
        logger.info('Agent safety list updated', { action, list, entryCount: updated[list].length })
      }
      return settingsSnapshot()
    }
    default:
      throw new Error('Invalid safety list request.')
  }
}

export function registerSafetyListHandlers(getOwner: () => WebContents | undefined): void {
  function authorize(event: Electron.IpcMainInvokeEvent) {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) throw new Error('Settings are only available to the main application window.')
  }
  ipcMain.handle(SAFETY_LISTS_CHANNEL, (event, request: SafetyListRequest) => {
    authorize(event)
    return handleRequest(request)
  })
  ipcMain.handle(BLOCKED_SITE_DOMAINS_CHANNEL, (event) => {
    authorize(event)
    return effectiveBlockedSites()
  })
}
