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
 * A key the destination already has keeps the destination value: the marker is written only
 * after a complete pass, so a run interrupted halfway re-enters here, and by then the values it
 * already copied are the authoritative ones.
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

export function readMemoryMigrationMarker(): MigrationMarker | undefined {
  const marker = readKey(MEMORY_MAIN_STORE_MIGRATION_KEY)
  return marker && typeof marker === 'object' ? (marker as MigrationMarker) : undefined
}

export function migrateRendererMemoryStore(raw: unknown): MemoryStoreMigrationResult {
  if (readMemoryMigrationMarker()) return { alreadyMigrated: true, copied: [], skippedExisting: [] }
  const values = (raw as { values?: Record<string, unknown> } | undefined)?.values
  if (values !== undefined && (typeof values !== 'object' || values === null || Array.isArray(values))) {
    throw new Error('The memory migration payload must carry an object of memory values.')
  }
  const entries = Object.entries(values ?? {})
  for (const [key] of entries) {
    if (!isMainOwnedMemoryKey(key)) throw new Error(`Unsupported memory storage key: ${key}`)
  }

  const copied: string[] = []
  const skippedExisting: string[] = []
  for (const [key, value] of entries) {
    if (readKey(key) !== undefined) {
      skippedExisting.push(key)
      continue
    }
    writeKey(key, value)
    copied.push(key)
  }

  // Confirm before the renderer may drop its copy: an unconfirmed key keeps the source for a
  // later retry, and the marker stays unwritten so the next launch re-runs this pass.
  for (const [key, value] of entries) {
    const stored = readKey(key)
    if (stored === undefined) throw new Error(`Memory migration could not confirm ${key}`)
    if (copied.includes(key) && !isDeepStrictEqual(stored, value)) {
      throw new Error(`Memory migration read back a different value for ${key}`)
    }
  }

  writeKey(MEMORY_MAIN_STORE_MIGRATION_KEY, {
    migratedAt: Date.now(),
    copied,
    skippedExisting
  } satisfies MigrationMarker)
  return { alreadyMigrated: false, copied, skippedExisting }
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
