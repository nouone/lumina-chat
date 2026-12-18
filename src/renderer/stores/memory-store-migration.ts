import { getLogger } from '@/lib/utils'
import platform from '@/platform'
import localforage from 'localforage'
import {
  MAIN_OWNED_MEMORY_KEYS,
  MEMORY_STORE_MIGRATION_CHANNEL,
  type MemoryStoreMigrationResult
} from '@shared/memory-store'

const log = getLogger('memory-store-migration')

/** Match DesktopPlatform's pre-Slice-7l memory keyspace. */
const legacyStore = localforage.createInstance({ name: 'chatboxstore' })

export interface MemoryStoreMigrationReport extends MemoryStoreMigrationResult {
  /** Legacy keys dropped from IndexedDB after the host confirmed the copy. */
  dropped: string[]
  failed?: string
}

/**
 * Read one legacy value. DesktopPlatform stored these as JSON strings, while older releases and
 * the migration pass itself could leave a structured value; an unparsable value carried no
 * memory the memory service would have shown, so it counts as nothing to copy but is still
 * cleared once the handoff is confirmed.
 */
async function legacyValue(key: string): Promise<{ state: 'value' | 'absent' | 'corrupt'; value?: unknown }> {
  const stored = await legacyStore.getItem<string>(key)
  if (stored === null || stored === undefined) return { state: 'absent' }
  if (typeof stored !== 'string') return { state: 'value', value: stored }
  try {
    return { state: 'value', value: JSON.parse(stored) }
  } catch {
    return { state: 'corrupt' }
  }
}

/**
 * One-time cutover of the renderer-persisted memory values into the main-owned store, on the
 * first desktop activation after the store moved to main (Slice 7l):
 *
 *  1. the four durable memory keys are read out of the renderer's IndexedDB keyspace;
 *  2. they are handed to the host command in one call, which writes them in one batch and only
 *     records its run-once marker after reading every value back;
 *  3. only after that confirmed result is each handed-over key removed from IndexedDB, so an
 *     interrupted migration keeps the renderer copy for the next launch and can never lose a
 *     memory. A key the host kept for itself is still dropped here, because the durable store is
 *     the authoritative one from then on.
 *
 * A failed call leaves IndexedDB untouched and is retried on the next launch; the memory feature
 * keeps working either way, since reads and writes already go to the main-owned store.
 */
export async function migratePersistedMemoriesToMainStore(): Promise<MemoryStoreMigrationReport> {
  const invoke = typeof window === 'undefined' ? undefined : window.electronAPI?.invoke
  if (!invoke || platform.type !== 'desktop') {
    return { alreadyMigrated: false, copied: [], skippedExisting: [], dropped: [] }
  }

  const entries = await Promise.all(
    MAIN_OWNED_MEMORY_KEYS.map(async (key) => ({ key, ...(await legacyValue(key)) }))
  )
  const handedOver = entries.filter((entry) => entry.state === 'value')
  const corrupt = entries.filter((entry) => entry.state === 'corrupt').map((entry) => entry.key)

  try {
    const result = (await invoke(MEMORY_STORE_MIGRATION_CHANNEL, {
      values: Object.fromEntries(handedOver.map((entry) => [entry.key, entry.value]))
    })) as MemoryStoreMigrationResult
    // A completed earlier pass already confirmed these values, so the renderer copies are stale
    // either way they were placed; the durable store is authoritative from here on.
    const droppedKeys = result.alreadyMigrated ? handedOver.map((entry) => entry.key) : [...result.copied, ...result.skippedExisting]
    const dropped = [...new Set([...droppedKeys, ...corrupt])]
    await Promise.all(dropped.map((key) => legacyStore.removeItem(key)))
    return { ...result, dropped }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error('Memory migration to the main store failed; kept the renderer copy for retry', error)
    return { alreadyMigrated: false, copied: [], skippedExisting: [], dropped: [], failed: message }
  }
}
