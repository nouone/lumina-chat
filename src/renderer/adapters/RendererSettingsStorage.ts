import type { SettingsRevision } from '@shared/desktop-settings'
import type { SettingsStoragePort } from '@chatbox/core/ports'
import platform from '@/platform'
import storage from '@/storage'

export const SETTINGS_STORAGE_KEY = 'settings'

/** Desktop hydrates from the committed host projection. Other hosts use local storage. */
export class RendererSettingsStorage implements SettingsStoragePort {
  private revision?: SettingsRevision

  get readHydrated(): SettingsStoragePort['readHydrated'] {
    const host = platform.desktopSettings
    if (!host) return undefined
    return async () => {
      const { epoch, revision, settings } = await host.read()
      this.revision = { epoch, revision }
      return settings
    }
  }

  read(): Promise<unknown> {
    return platform.isDesktopLike ? platform.getSettings() : storage.getItem(SETTINGS_STORAGE_KEY, null)
  }

  async write(value: unknown): Promise<void> {
    const host = platform.desktopSettings
    if (!host) return storage.setItem(SETTINGS_STORAGE_KEY, value)
    if (!this.revision) throw new Error('Desktop settings must be hydrated before writing.')
    const { epoch, revision } = await host.commit({ operation: 'replace', expected: this.revision, settings: value })
    this.revision = { epoch, revision }
  }

  async remove(): Promise<void> {
    const host = platform.desktopSettings
    if (!host) return storage.removeItem(SETTINGS_STORAGE_KEY)
    if (!this.revision) throw new Error('Desktop settings must be hydrated before resetting.')
    const { epoch, revision } = await host.commit({ operation: 'reset', expected: this.revision })
    this.revision = { epoch, revision }
  }
}
