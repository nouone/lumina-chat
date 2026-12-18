import { getLogger } from '@/lib/utils'
import platform from '@/platform'
import { isEqual } from 'lodash'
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
  /** Legacy keys removed from IndexedDB: host-confirmed copies, plus garbage a pass cleared. */
  dropped: string[]
  /** Legacy keys kept because the host neither copied them nor holds an equal value. */
  retained: string[]
  failed?: string
}

/**
 * Read one legacy value. DesktopPlatform stored these as JSON strings, while older releases and
 * the migration pass itself could leave a structured value; an unparsable value is one the memory
 * service could never have shown (its reader returned null for it), so it is nothing to copy, but
 * it is only cleared once a host pass has completed.
 */
async function legacyValue(key: string): Promise<{ state: 'value' | 'absent' | 'unreadable'; value?: unknown }> {
  const stored = await legacyStore.getItem<string>(key)
  if (stored === null || stored === undefined) return { state: 'absent' }
  if (typeof stored !== 'string') return { state: 'value', value: stored }
  try {
    return { state: 'value', value: JSON.parse(stored) }
  } catch {
    return { state: 'unreadable' }
  }
}

/**
 * Whether the host accounted for one legacy value: it either copied it and confirmed the copy,
 * or it already holds an equal value. Anything else — a host that kept a different value for
 * itself, a value it never received, a value it could not confirm — leaves the legacy copy alone.
 * The legacy copy costs nothing to keep (reads and writes already go to the main store), while
 * dropping a value the destination does not hold loses the memory for good.
 */
function confirmedByHost(
  key: string,
  legacy: unknown,
  result: Pick<MemoryStoreMigrationResult, 'copied' | 'destinations'>
): boolean {
  if (result.copied.includes(key)) return true
  const destination = result.destinations?.[key]
  return destination !== undefined && isEqual(destination, legacy)
}

/**
 * One-time cutover of the renderer-persisted memory values into the main-owned store, on the
 * first desktop activation after the store moved to main (Slice 7l):
 *
 *  1. the four durable memory keys are read out of the renderer's IndexedDB keyspace;
 *  2. they are handed to the host command in one call, which writes them in one batch and only
 *     records its run-once marker after reading every value back;
 *  3. each legacy key is removed only after the host confirmed *that value* — it copied it, or it
 *     already holds an equal one. A key the host skipped because it holds a different value keeps
 *     its legacy copy instead of losing it, and the next launch offers it again.
 *
 * A failed call leaves IndexedDB untouched and is retried on the next launch; the memory feature
 * keeps working either way, since reads and writes already go to the main-owned store.
 */
export async function migratePersistedMemoriesToMainStore(): Promise<MemoryStoreMigrationReport> {
  const empty = { alreadyMigrated: false, copied: [], skippedExisting: [], destinations: {} }
  const invoke = typeof window === 'undefined' ? undefined : window.electronAPI?.invoke
  if (!invoke || platform.type !== 'desktop') {
    return { ...empty, dropped: [], retained: [] }
  }

  const entries = await Promise.all(
    MAIN_OWNED_MEMORY_KEYS.map(async (key) => ({ key, ...(await legacyValue(key)) }))
  )
  const handedOver = entries.filter((entry) => entry.state === 'value')
  const unreadable = entries.filter((entry) => entry.state === 'unreadable')

  try {
    const result = (await invoke(MEMORY_STORE_MIGRATION_CHANNEL, {
      values: Object.fromEntries(handedOver.map((entry) => [entry.key, entry.value]))
    })) as MemoryStoreMigrationResult
    const confirmed = handedOver
      .filter((entry) => confirmedByHost(entry.key, entry.value, result))
      .map((entry) => entry.key)
    // An unparsable value is not a memory the service could ever have shown, so a completed pass
    // may clear it; a failed pass keeps everything, including the garbage, so nothing is lost
    // while the host is unavailable.
    const dropped = [...confirmed, ...unreadable.map((entry) => entry.key)]
    const retained = handedOver.map((entry) => entry.key).filter((key) => !confirmed.includes(key))
    await Promise.all(dropped.map((key) => legacyStore.removeItem(key)))
    if (retained.length > 0) {
      log.warn(`Memory migration kept the renderer copy of ${retained.join(', ')}; the main store does not hold it`)
    }
    return { ...result, dropped, retained }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error('Memory migration to the main store failed; kept the renderer copy for retry', error)
    return {
      ...empty,
      dropped: [],
      retained: [...handedOver.map((entry) => entry.key), ...unreadable.map((entry) => entry.key)],
      failed: message
    }
  }
}
