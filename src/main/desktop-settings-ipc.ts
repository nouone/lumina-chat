import { DESKTOP_SETTINGS } from '@shared/desktop-settings'
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { DesktopSettingsAuthority } from './desktop-settings'

function isSettingsKey(key: string): boolean {
  return key === 'settings' || key.startsWith('settings.')
}

function assertGenericStoreKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || isSettingsKey(key)) throw new Error('Use the desktop settings API.')
}

export function registerDesktopSettingsHandlers(
  getOwner: () => WebContents | undefined,
  authority: DesktopSettingsAuthority,
  onCommit: () => void
): void {
  function authorize(event: IpcMainInvokeEvent) {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      throw new Error('Settings are only available to the main application window.')
    }
  }

  if (authority.protectsCredentials) {
    authority.subscribe(({ epoch, revision }) => {
      const owner = getOwner()
      if (owner && !owner.isDestroyed()) owner.send(DESKTOP_SETTINGS.changed, { epoch, revision })
      onCommit()
    })
  }

  ipcMain.handle(DESKTOP_SETTINGS.read, (event) => {
    authorize(event)
    return authority.read()
  })
  ipcMain.handle(DESKTOP_SETTINGS.portableExport, (event, credentials: unknown) => {
    authorize(event)
    if (typeof credentials !== 'boolean') throw new Error('Select a portable settings export mode.')
    return authority.exportPortable(credentials)
  })
  ipcMain.handle(DESKTOP_SETTINGS.commit, (event, command: unknown) => {
    authorize(event)
    const snapshot = authority.commit(command)
    if (!authority.protectsCredentials) onCommit()
    return snapshot
  })
}

export function registerGenericStoreHandlers(store: typeof import('./store-node').store): void {
  ipcMain.handle('getStoreValue', (_event, key: unknown) => {
    assertGenericStoreKey(key)
    return store.get(key)
  })
  ipcMain.handle('setStoreValue', (_event, key: unknown, dataJson: string) => {
    assertGenericStoreKey(key)
    store.set(key, JSON.parse(dataJson))
  })
  ipcMain.handle('delStoreValue', (_event, key: unknown) => {
    assertGenericStoreKey(key)
    store.delete(key as Parameters<typeof store.delete>[0])
  })
  ipcMain.handle('getAllStoreValues', () => {
    return JSON.stringify(Object.fromEntries(Object.entries(store.store).filter(([key]) => !isSettingsKey(key))))
  })
  ipcMain.handle('getAllStoreKeys', () => {
    return Object.keys(store.store).filter((key) => !isSettingsKey(key))
  })
  ipcMain.handle('setAllStoreValues', (_event, dataJson: string) => {
    const data = JSON.parse(dataJson)
    for (const key of Object.keys(data)) assertGenericStoreKey(key)
    store.store = { ...store.store, ...data }
  })
}
