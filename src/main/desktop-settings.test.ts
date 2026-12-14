import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Store from 'electron-store'
import { createDefaultSettings, encodePersistedSettings } from '@chatbox/core/domain/settings'
import { DESKTOP_SETTINGS } from '@shared/desktop-settings'
import type { WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopSettingsAuthority } from './desktop-settings'
import { registerDesktopSettingsHandlers, registerGenericStoreHandlers } from './desktop-settings-ipc'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
}))

function handler(channel: string) {
  const invoke = handlers.get(channel)
  if (!invoke) throw new Error(`No handler registered for ${channel}`)
  return invoke
}

function fixture(raw?: unknown, legacy = false) {
  let stored = raw
  const disk = {
    read: () => structuredClone(stored),
    write: vi.fn((value: unknown) => {
      stored = structuredClone(value)
    }),
    isLegacyProfile: () => legacy,
  }
  return { authority: new DesktopSettingsAuthority(disk), disk }
}

describe('desktop settings authority', () => {
  it('reads the committed revision from an independently opened config file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumina-settings-'))
    const open = () => {
      const store = new Store({ cwd: directory })
      return new DesktopSettingsAuthority({
        read: () => store.get('settings'),
        write: (value) => store.set('settings', value),
        isLegacyProfile: () => false,
      })
    }
    try {
      const authority = open()
      const { epoch, revision } = authority.read()
      authority.commit({
        operation: 'replace',
        expected: { epoch, revision },
        settings: { fontSize: 18, providers: { openai: { apiKey: 'test-only-key' } } },
      })
      expect(open().read()).toMatchObject({
        revision: 1,
        settings: { fontSize: 18, providers: { openai: { apiKey: 'test-only-key' } } },
      })
    } finally {
      try {
        unlinkSync(join(directory, 'config.json'))
      } finally {
        rmdirSync(directory)
      }
    }
  })

  it('reads first-launch defaults without creating a settings file entry', () => {
    const { authority, disk } = fixture()
    expect(authority.read()).toMatchObject({ status: 'missing', revision: 0, settings: createDefaultSettings() })
    expect(disk.write).not.toHaveBeenCalled()
  })

  it('durably upgrades flat settings and preserves migrated custom IDs across restart', () => {
    const { authority, disk } = fixture(
      {
        aiProvider: 'openai',
        openaiKey: 'legacy-key',
        model: 'legacy-model',
        customProviders: [{ name: 'Custom', key: 'custom-key', model: 'custom-model' }],
      },
      true
    )
    const first = authority.read()
    expect(first.status).toBe('ready')
    expect(first.settings.providers?.openai?.apiKey).toBe('legacy-key')
    expect(first.settings).toMatchObject({ aiProvider: 'openai', model: 'legacy-model' })
    const id = first.settings.customProviders?.[0]?.id
    expect(id).toMatch(/^custom-provider-/)
    expect(id && first.settings.providers?.[id]?.apiKey).toBe('custom-key')
    const restarted = new DesktopSettingsAuthority(disk).read()
    expect(restarted.epoch).not.toBe(first.epoch)
    expect(restarted.settings).toEqual(first.settings)
    expect(disk.write).toHaveBeenCalledOnce()
  })

  it('applies shared migrations and the current telemetry policy', () => {
    const { authority, disk } = fixture({ allowReportingAndTracking: true, licenseKey: 'legacy-license' })
    expect(authority.read().settings).toMatchObject({
      allowReportingAndTracking: false,
      licenseActivationMethod: 'manual',
    })
    expect(disk.write).toHaveBeenCalledOnce()
    const current = fixture(encodePersistedSettings({ ...createDefaultSettings(), fontSize: 18 }))
    expect(current.authority.read().settings.fontSize).toBe(18)
    expect(current.disk.write).not.toHaveBeenCalled()
  })

  it.each([null, [], 'corrupt', { __version: 9 }, { __version: -1 }, { __version: 0.5 }, { __version: '8' }])(
    'preserves invalid input and provides a recoverable projection for %j',
    (input) => {
      const { authority, disk } = fixture(input)
      expect(authority.read()).toMatchObject({ status: 'invalid', settings: { allowReportingAndTracking: false } })
      expect(disk.read()).toEqual(input)
      expect(disk.write).not.toHaveBeenCalled()
    }
  )

  it('only publishes durable commits and rejects stale revisions and epochs', () => {
    const { authority, disk } = fixture()
    const { epoch, revision } = authority.read()
    const command = { operation: 'replace', expected: { epoch, revision }, settings: { fontSize: 18 } }
    disk.write.mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    expect(() => authority.commit(command)).toThrow('disk full')
    expect(authority.read()).toMatchObject({ revision: 0, status: 'missing' })
    const next = authority.commit(command)
    expect(next).toMatchObject({ revision: 1, status: 'ready', settings: { fontSize: 18 } })
    next.settings.fontSize = 22
    expect(authority.read().settings.fontSize).toBe(18)
    expect(() => authority.commit(command)).toThrow('Reload settings')
    const restarted = new DesktopSettingsAuthority(disk)
    expect(restarted.read()).toMatchObject({ revision: 1, settings: { fontSize: 18 } })
    expect(() => restarted.commit({ ...command, expected: { epoch, revision: 1 } })).toThrow('Reload settings')
    const cursor = restarted.read()
    expect(
      restarted.commit({ operation: 'reset', expected: { epoch: cursor.epoch, revision: cursor.revision } })
    ).toMatchObject({ revision: 2, settings: createDefaultSettings() })
  })
})

describe('desktop settings IPC', () => {
  beforeEach(() => handlers.clear())

  it('requires the owner main frame, including on reconnect', () => {
    const { authority, disk } = fixture()
    const onCommit = vi.fn()
    let owner = { mainFrame: {} }
    registerDesktopSettingsHandlers(() => owner as unknown as WebContents, authority, onCommit)
    const read = handler(DESKTOP_SETTINGS.read)
    const commit = handler(DESKTOP_SETTINGS.commit)
    const event = { sender: owner, senderFrame: owner.mainFrame }
    const first = authority.read()
    const command = { operation: 'reset', expected: { epoch: first.epoch, revision: first.revision } }
    expect(() => read({ ...event, senderFrame: {} })).toThrow('main application window')
    expect(() => commit({ ...event, sender: {} }, command)).toThrow('main application window')
    expect(() => commit(event, { ...command, operation: 'delete' })).toThrow()
    expect(disk.write).not.toHaveBeenCalled()
    expect(commit(event, command)).toMatchObject({ revision: 1 })
    expect(onCommit).toHaveBeenCalledOnce()
    owner = { mainFrame: {} }
    expect(() => read(event)).toThrow('main application window')
    expect(read({ sender: owner, senderFrame: owner.mainFrame })).toMatchObject({ revision: 1 })
  })

  it('requires portable export mode and main frame authorization', () => {
    const { authority } = fixture(
      encodePersistedSettings({
        ...createDefaultSettings(),
        providers: { openai: { apiKey: 'portable-fixture-key' } },
      })
    )
    const owner = { mainFrame: {} }
    registerDesktopSettingsHandlers(
      () => owner as unknown as WebContents,
      authority,
      () => {}
    )
    const exportPortable = handler(DESKTOP_SETTINGS.portableExport)
    const event = { sender: owner, senderFrame: owner.mainFrame }
    expect(() => exportPortable({ ...event, senderFrame: {} }, true)).toThrow('main application window')
    expect(() => exportPortable(event, undefined)).toThrow('export mode')
    expect(JSON.stringify(exportPortable(event, false))).not.toContain('portable-fixture-key')
    expect(JSON.stringify(exportPortable(event, true))).toContain('portable-fixture-key')
  })

  it('blocks single, dotted and mixed bulk writes and omits settings from bulk reads', () => {
    const store = {
      store: { settings: { providers: { openai: { apiKey: 'plaintext' } } }, 'settings.shadow': 'hidden', configs: {} },
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
    }
    registerGenericStoreHandlers(store as unknown as Parameters<typeof registerGenericStoreHandlers>[0])
    for (const key of ['settings', 'settings.providers.openai.apiKey', ['settings', 'providers']]) {
      expect(() => handler('getStoreValue')({}, key)).toThrow('desktop settings API')
      expect(() => handler('setStoreValue')({}, key, '{}')).toThrow('desktop settings API')
      expect(() => handler('delStoreValue')({}, key)).toThrow('desktop settings API')
    }
    for (const key of ['settings', 'settings.providers']) {
      expect(() => handler('setAllStoreValues')({}, JSON.stringify({ configs: { changed: true }, [key]: {} }))).toThrow(
        'desktop settings API'
      )
    }
    expect(store.store.configs).toEqual({})
    expect(store.get).not.toHaveBeenCalled()
    expect(store.set).not.toHaveBeenCalled()
    expect(store.delete).not.toHaveBeenCalled()
    expect(handler('getAllStoreValues')({})).toBe('{"configs":{}}')
    expect(handler('getAllStoreKeys')({})).toEqual(['configs'])
  })
})
