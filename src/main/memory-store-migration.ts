import { isDeepStrictEqual } from 'node:util'
import { MEMORY_STORE_MIGRATION_CHANNEL, isMainOwnedMemoryKey } from '@shared/memory-store'
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { MEMORY_MAIN_STORE_MIGRATION_KEY, type MemoryStoreMigrationResult } from '@shared/memory-store'
import { store } from './store-node'

/**
 * One-time handoff of the renderer-persisted memory values (the IndexedDB keyspace the memory
 * feature used before Slice 7l) into the main-owned store, following the renderer queue
 * handoff: the destination writes everything in one synchronous batch, confirms every value by
 * reading it back, and only then records the run-once marker. The renderer keeps its IndexedDB
 * copy until that confirmed result comes back, so an interrupted migration is retried by the
 * next launch and can never lose a memory.
 *
 * An empty destination is not an existing value. A memory write by the UI before the handoff
 * lands a default seed (`[]` / `{}` / `null`) in the main store, and treating that seed as
 * existing would discard the user's real IndexedDB list for good. So a key counts as already
 * owned (`skippedExisting`) only when the destination holds a non-empty value; anything empty is
 * overwritten by the legacy value.
 *
 * Every pass also reports the non-empty values the destination holds (`destinations`), because
 * the renderer may only drop a legacy copy the destination actually confirms — either by copying
 * it or by already holding an equal value. A legacy copy the destination neither copied nor
 * matches stays in IndexedDB instead of being dropped on the host's say-so.
 */

interface MigrationMarker {
  migratedAt: number
  copied: string[]
  skippedExisting: string[]
}

function readKey(key: string): unknown {
  return (store as unknown as { get: (key: string) => unknown }).get(key)
}

function writeKey(key: string, value: unknown): void {
  ;(store as unknown as { set: (key: string, value: unknown) => void }).set(key, value)
}

/** A value the memory feature could have produced before it ever held a memory. */
function isEmptySeed(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as object).length === 0
  return false
}

/** The current destination values for the handed-over keys, so the renderer can compare. */
function readDestinations(keys: readonly string[]): Record<string, unknown> {
  const destinations: Record<string, unknown> = {}
  for (const key of keys) {
    const value = readKey(key)
    if (value !== undefined) destinations[key] = value
  }
  return destinations
}

function migrationEntries(raw: unknown): [string, unknown][] {
  const values = (raw as { values?: Record<string, unknown> } | undefined)?.values
  if (values !== undefined && (typeof values !== 'object' || values === null || Array.isArray(values))) {
    throw new Error('The memory migration payload must carry an object of memory values.')
  }
  const entries = Object.entries(values ?? {})
  for (const [key] of entries) {
    if (!isMainOwnedMemoryKey(key)) throw new Error(`Unsupported memory storage key: ${key}`)
  }
  return entries
}

export function readMemoryMigrationMarker(): MigrationMarker | undefined {
  const marker = readKey(MEMORY_MAIN_STORE_MIGRATION_KEY)
  return marker && typeof marker === 'object' ? (marker as MigrationMarker) : undefined
}

export function migrateRendererMemoryStore(raw: unknown): MemoryStoreMigrationResult {
  const entries = migrationEntries(raw)
  // A completed earlier pass has nothing left to copy, but the renderer still needs the current
  // destination values to decide which of its leftover copies are safe to drop.
  if (readMemoryMigrationMarker()) {
    return {
      alreadyMigrated: true,
      copied: [],
      skippedExisting: [],
      destinations: readDestinations(entries.map(([key]) => key))
    }
  }

  const copied: string[] = []
  const skippedExisting: string[] = []
  for (const [key, value] of entries) {
    if (isEmptySeed(readKey(key))) {
      writeKey(key, value)
      copied.push(key)
    } else {
      skippedExisting.push(key)
    }
  }

  // Confirm before the renderer may drop its copy: an unconfirmed key keeps the source for a
  // later retry, and the marker stays unwritten so the next launch re-runs this pass.
  for (const [key, value] of entries) {
    const stored = readKey(key)
    if (copied.includes(key)) {
      if (stored === undefined || !isDeepStrictEqual(stored, value)) {
        throw new Error(`Memory migration could not confirm ${key}`)
      }
      continue
    }
    if (isEmptySeed(stored)) throw new Error(`Memory migration could not confirm ${key}`)
  }

  writeKey(MEMORY_MAIN_STORE_MIGRATION_KEY, {
    migratedAt: Date.now(),
    copied,
    skippedExisting
  } satisfies MigrationMarker)
  return { alreadyMigrated: false, copied, skippedExisting, destinations: readDestinations(entries.map(([key]) => key)) }
}

/** The one IPC client is the main application window, as for every other desktop store channel. */
export function registerMemoryStoreMigrationHandler(getOwner: () => WebContents | undefined): void {
  ipcMain.handle(MEMORY_STORE_MIGRATION_CHANNEL, (event: IpcMainInvokeEvent, raw: unknown) => {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      throw new Error('Memory migration is only available to the main application window.')
    }
    return migrateRendererMemoryStore(raw)
  })
}
