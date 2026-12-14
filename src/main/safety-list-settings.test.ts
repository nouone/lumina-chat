import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { BLOCKED_SITE_DOMAINS_CHANNEL } from '@shared/blocked-sites'
import { requiresCommandApproval, SAFETY_LISTS_CHANNEL, SAFETY_SETTINGS_FILE, type SafetyListSnapshot } from '@shared/safety-lists'

const fixture = vi.hoisted(() => ({ profile: '', handlers: new Map<string, (...args: any[]) => any>(), write: vi.fn(), log: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.profile },
  ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => fixture.handlers.set(name, handler) },
}))
vi.mock('electron-store', () => ({ default: class {
  get(_key: string, fallback: unknown) { return fallback }
  set = fixture.write
} }))
vi.mock('./util', () => ({ getLogger: () => ({ info: fixture.log }) }))

import { registerSafetyListHandlers } from './safety-list-settings'
import { assertDesktopToolPathAllowed, assertDesktopToolSourceAllowed } from './desktop-tool-protected-paths'

afterEach(() => vi.unstubAllEnvs())

it('merges, persists, audits and immediately enforces desktop settings additions', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumina-safety-lists-'))
  try {
    fixture.profile = path.join(root, 'profile')
    const workspace = path.join(root, 'workspace')
    mkdirSync(fixture.profile)
    mkdirSync(workspace)
    vi.stubEnv('VITE_RUN_HISTORY', '1')
    vi.stubEnv('LUMINA_BROWSER_BLOCKED_DOMAINS', 'env.example')
    const owner = { mainFrame: {} }
    registerSafetyListHandlers(() => owner as never)
    const event = { sender: owner, senderFrame: owner.mainFrame }
    const request = (value: unknown) => fixture.handlers.get(SAFETY_LISTS_CHANNEL)!(event, value)
    const list = (): SafetyListSnapshot => request({ action: 'list' })
    expect(list().defaults.blockedSites).toContain('coinbase.com')
    expect(list().effective.blockedSites).toContain('env.example')
    expect(() => fixture.handlers.get(SAFETY_LISTS_CHANNEL)!({ sender: owner, senderFrame: {} }, { action: 'list' })).toThrow('main application window')
    request({ action: 'add', list: 'blockedSites', entry: 'Bank.Example.' })
    expect(fixture.handlers.get(BLOCKED_SITE_DOMAINS_CHANNEL)!(event)).toContain('bank.example')
    expect(request({ action: 'testUrl', value: 'https://secure.bank.example' })).toEqual({ blocked: true })
    expect(() => assertDesktopToolSourceAllowed('curl https://secure.bank.example')).toThrow('blocked site')
    request({ action: 'add', list: 'protectedFolders', entry: workspace })
    expect(request({ action: 'testPath', value: path.join(workspace, 'secret.txt') })).toEqual({ blocked: true })
    expect(() => assertDesktopToolPathAllowed(path.join(workspace, 'secret.txt'), () => fixture.profile)).toThrow()
    expect(() => assertDesktopToolPathAllowed(path.join(fixture.profile, SAFETY_SETTINGS_FILE), () => fixture.profile)).toThrow()
    expect(() => assertDesktopToolSourceAllowed(`Set-Content "${SAFETY_SETTINGS_FILE}" '{}' `)).toThrow('protected tool location')
    request({ action: 'add', list: 'alwaysAskCommands', entry: 'Get-ChildItem' })
    expect(requiresCommandApproval('Get-ChildItem .', list().effective.alwaysAskCommands)).toBe(true)
    expect(requiresCommandApproval('Get-ChildItemSafe .', list().effective.alwaysAskCommands)).toBe(false)
    request({ action: 'remove', list: 'blockedSites', entry: 'bank.example' })
    request({ action: 'remove', list: 'blockedSites', entry: 'coinbase.com' })
    expect(request({ action: 'testUrl', value: 'https://bank.example' })).toEqual({ blocked: false })
    expect(request({ action: 'testUrl', value: 'https://coinbase.com' })).toEqual({ blocked: true })
    expect(fixture.write).toHaveBeenCalledTimes(4)
    expect(fixture.log).toHaveBeenCalledTimes(4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
