/**
 * TestPlatform - platform implementation for integration tests
 *
 * Features:
 * - Uses in-memory storage, no dependency on real filesystem or database
 * - Supports file conversation test scenarios
 * - Can export session results to files
 */

import { InMemorySessionRowStore } from '@chatbox/core/testing'
import type { AnalyticsEventParams } from '@shared/analytics'
import * as defaults from '@shared/defaults'
import type { Config, Language, Settings, ShortcutSetting } from '@shared/types'
import { v4 as uuidv4 } from 'uuid'
import { type ImageGenerationStorage, IndexedDBImageGenerationStorage } from '@/storage/ImageGenerationStorage'
import { IndexedDBSessionMetaStorage, type SessionMetaStorage } from '@/storage/SessionMetaStorage'
import type { Exporter, Platform, PlatformType, Storage } from './interfaces'
import type { KnowledgeBaseController } from './knowledge-base/interface'
import type { SessionAttachmentRagController } from './session-attachment-rag/interface'

/**
 * In-memory storage class for the test environment
 */
export class InMemoryStorage implements Storage {
  private store = new Map<string, any>()

  public getStorageType(): string {
    return 'IN_MEMORY'
  }

  public async setStoreValue(key: string, value: any): Promise<void> {
    this.store.set(key, JSON.parse(JSON.stringify(value)))
  }

  public async getStoreValue(key: string): Promise<any> {
    const value = this.store.get(key)
    return value !== undefined ? value : null
  }

  public async delStoreValue(key: string): Promise<void> {
    this.store.delete(key)
  }

  public async getAllStoreValues(): Promise<{ [key: string]: any }> {
    const result: { [key: string]: any } = {}
    this.store.forEach((value, key) => {
      result[key] = value
    })
    return result
  }

  public async getAllStoreKeys(): Promise<string[]> {
    return Array.from(this.store.keys())
  }

  public async setAllStoreValues(data: { [key: string]: any }): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      await this.setStoreValue(key, value)
    }
  }

  public clear(): void {
    this.store.clear()
  }
}

/**
 * Test exporter
 */
class TestExporter implements Exporter {
  private exports: Map<string, any> = new Map()

  async exportBlob(filename: string, blob: Blob, encoding?: 'utf8' | 'ascii' | 'utf16'): Promise<void> {
    const text = await blob.text()
    this.exports.set(filename, text)
  }

  async exportTextFile(filename: string, content: string): Promise<void> {
    this.exports.set(filename, content)
  }

  async exportImageFile(basename: string, base64: string): Promise<void> {
    this.exports.set(basename, base64)
  }

  async exportByUrl(filename: string, url: string): Promise<void> {
    this.exports.set(filename, url)
  }

  async exportStreamingFile(
    filename: string,
    dataCallback: () => AsyncGenerator<Uint8Array, void, unknown>,
    _mimeType: string,
    signal?: AbortSignal
  ) {
    const parts: Uint8Array[] = []
    for await (const part of dataCallback()) {
      signal?.throwIfAborted()
      parts.push(part.slice())
    }
    signal?.throwIfAborted()
    const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
    let offset = 0
    for (const part of parts) {
      result.set(part, offset)
      offset += part.length
    }
    this.exports.set(filename, result)
    return { boundedMemory: false }
  }

  getExport(filename: string): any {
    return this.exports.get(filename)
  }

  getAllExports(): Map<string, any> {
    return new Map(this.exports)
  }

  clear(): void {
    this.exports.clear()
  }
}

/**
 * TestPlatform implementation
 */
export default class TestPlatform implements Platform {
  public type: PlatformType = 'web'
  public readonly isDesktopLike = false
  public exporter: TestExporter = new TestExporter()

  private storage = new InMemoryStorage()
  private _sessionMetaStorage: SessionMetaStorage | null = null
  private _sessionRowStore: InMemorySessionRowStore | null = null
  private _imageGenerationStorage: ImageGenerationStorage | null = null
  private blobs = new Map<string, string>()
  private configs: Config | null = null
  private settings: Settings | null = null

  constructor() {
    // Initialize default settings
    this.configs = defaults.newConfigs()
    this.settings = defaults.settings()
  }

  // ============ Storage interface implementation ============

  public getStorageType(): string {
    return 'IN_MEMORY_TEST'
  }

  public async setStoreValue(key: string, value: any): Promise<void> {
    return this.storage.setStoreValue(key, value)
  }

  public async getStoreValue(key: string): Promise<any> {
    return this.storage.getStoreValue(key)
  }

  public async delStoreValue(key: string): Promise<void> {
    return this.storage.delStoreValue(key)
  }

  public async getAllStoreValues(): Promise<{ [key: string]: any }> {
    return this.storage.getAllStoreValues()
  }

  public async getAllStoreKeys(): Promise<string[]> {
    return this.storage.getAllStoreKeys()
  }

  public async setAllStoreValues(data: { [key: string]: any }): Promise<void> {
    return this.storage.setAllStoreValues(data)
  }

  // ============ Blob storage implementation ============

  public async getStoreBlob(key: string): Promise<string | null> {
    return this.blobs.get(key) ?? null
  }

  public async setStoreBlob(key: string, value: string): Promise<void> {
    this.blobs.set(key, value)
  }

  public async delStoreBlob(key: string): Promise<void> {
    this.blobs.delete(key)
  }

  public async listStoreBlobKeys(): Promise<string[]> {
    return Array.from(this.blobs.keys())
  }

  // ============ System-related ============

  public async getVersion(): Promise<string> {
    return 'test'
  }

  public async getPlatform(): Promise<string> {
    return 'test'
  }

  public async getArch(): Promise<string> {
    return 'test'
  }

  public async shouldUseDarkColors(): Promise<boolean> {
    return false
  }

  public onSystemThemeChange(callback: () => void): () => void {
    return () => {}
  }

  public onWindowShow(callback: () => void): () => void {
    return () => {}
  }

  public onWindowFocused(callback: () => void): () => void {
    return () => {}
  }

  public async isWindowFocused(): Promise<boolean> {
    return true
  }

  public onUpdateDownloaded(callback: () => void): () => void {
    return () => {}
  }

  public async openLink(url: string): Promise<void> {
    // no-op in test
  }

  public async getDeviceName(): Promise<string> {
    return 'test-device'
  }

  public async getInstanceName(): Promise<string> {
    return 'test-instance'
  }

  public async getLocale(): Promise<Language> {
    return 'en'
  }

  public async ensureShortcutConfig(config: ShortcutSetting): Promise<void> {
    // no-op in test
  }

  public async ensureProxyConfig(config: { proxy?: string }): Promise<void> {
    // no-op in test
  }

  public async relaunch(): Promise<void> {
    // no-op in test
  }

  // ============ Data config ============

  public async getConfig(): Promise<Config> {
    if (!this.configs) {
      this.configs = defaults.newConfigs()
    }
    return this.configs
  }

  public async getSettings(): Promise<Settings> {
    if (!this.settings) {
      this.settings = defaults.settings()
    }
    return this.settings
  }

  // ============ Tracking ============

  public initTracking(): void {
    // no-op in test
  }

  public trackingEvent(name: string, params: AnalyticsEventParams): void {
    // no-op in test
  }

  // ============ Notifications ============

  public async shouldShowAboutDialogWhenStartUp(): Promise<boolean> {
    return false
  }

  public async appLog(level: string, message: string): Promise<void> {
    console.log(`[${level}] ${message}`)
  }

  public async exportLogs(): Promise<string> {
    return ''
  }

  public async clearLogs(): Promise<void> {
    // no-op
  }

  public async ensureAutoLaunch(enable: boolean): Promise<void> {
    // no-op
  }

  public async parseFileLocally(file: File): Promise<{ key?: string; isSupported: boolean }> {
    // Simple implementation: read file content
    try {
      const text = await file.text()
      const key = `parseFile-${uuidv4()}`
      await this.setStoreBlob(key, text)
      return { key, isSupported: true }
    } catch {
      return { isSupported: false }
    }
  }

  public getLocalFilePath(file: File): string {
    return file.path || ''
  }

  public async isFullscreen(): Promise<boolean> {
    return false
  }

  public async setFullscreen(enabled: boolean): Promise<void> {
    // no-op
  }

  public async installUpdate(): Promise<void> {
    throw new Error('Method not implemented in test platform.')
  }

  public getKnowledgeBaseController(): KnowledgeBaseController {
    throw new Error('Knowledge base not implemented in test platform.')
  }

  public getSessionAttachmentRagController(): SessionAttachmentRagController {
    throw new Error('Session attachment RAG not implemented in test platform.')
  }

  public getImageGenerationStorage(): ImageGenerationStorage {
    if (!this._imageGenerationStorage) {
      this._imageGenerationStorage = new IndexedDBImageGenerationStorage()
    }
    return this._imageGenerationStorage
  }

  public getSessionMetaStorage(): SessionMetaStorage {
    if (!this._sessionMetaStorage) {
      this._sessionMetaStorage = new IndexedDBSessionMetaStorage()
    }
    return this._sessionMetaStorage
  }

  public getSessionRowStore(): InMemorySessionRowStore {
    if (!this._sessionRowStore) {
      this._sessionRowStore = new InMemorySessionRowStore()
    }
    return this._sessionRowStore
  }

  public async minimize(): Promise<void> {
    // no-op
  }

  public async maximize(): Promise<void> {
    // no-op
  }

  public async unmaximize(): Promise<void> {
    // no-op
  }

  public async closeWindow(): Promise<void> {
    // no-op
  }

  public async isMaximized(): Promise<boolean> {
    return false
  }

  public onMaximizedChange(callback: (isMaximized: boolean) => void): () => void {
    return () => {}
  }

  // ============ Test helper methods ============

  /**
   * Load file content into blob storage
   * @param storageKey the storage key
   * @param content the file content
   */
  public loadFile(storageKey: string, content: string): void {
    this.blobs.set(storageKey, content)
  }

  /**
   * Load files in bulk
   * @param files file map { storageKey: content }
   */
  public loadFiles(files: Record<string, string>): void {
    for (const [key, content] of Object.entries(files)) {
      this.blobs.set(key, content)
    }
  }

  /**
   * Get all blob storage content
   */
  public getAllBlobs(): Record<string, string> {
    const result: Record<string, string> = {}
    this.blobs.forEach((value, key) => {
      result[key] = value
    })
    return result
  }

  /**
   * Clear all storage
   */
  public clear(): void {
    this.storage.clear()
    this.blobs.clear()
    this.exporter.clear()
    this.configs = null
    this.settings = null
    this._sessionMetaStorage = null
    this._sessionRowStore?.clear()
    this._sessionRowStore = null
    this._imageGenerationStorage = null
  }

  /**
   * Set settings for tests
   */
  public setSettings(settings: Partial<Settings>): void {
    this.settings = { ...defaults.settings(), ...settings }
  }

  /**
   * Set config for tests
   */
  public setConfig(config: Partial<Config>): void {
    this.configs = { ...defaults.newConfigs(), ...config }
  }

  /**
   * Get the internal storage instance
   */
  public getInternalStorage(): InMemoryStorage {
    return this.storage
  }
}
