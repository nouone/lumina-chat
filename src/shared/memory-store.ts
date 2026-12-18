import {
  AGENT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY
} from '@chatbox/core/application/memory'

/**
 * Durable memory keys (Slice 7l): the values behind the memory feature are owned by the
 * main process on desktop. The renderer reaches them through the generic store channel, and
 * main-host prompt preparation reads them directly, so both hosts resolve one store instead
 * of one per process.
 */
export const MAIN_OWNED_MEMORY_KEYS: readonly string[] = [
  AGENT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY
]

/**
 * Run-once marker of the one-time IndexedDB → main-store copy. It lives in the destination
 * store so a lost renderer profile cannot re-run the copy over newer main-side values.
 */
export const MEMORY_MAIN_STORE_MIGRATION_KEY = 'agent-memories-main-store-v1'

export function isMainOwnedMemoryKey(key: string): boolean {
  return MAIN_OWNED_MEMORY_KEYS.includes(key) || key === MEMORY_MAIN_STORE_MIGRATION_KEY
}

/** One-time handoff of the renderer's IndexedDB memory copies into the main-owned store. */
export const MEMORY_STORE_MIGRATION_CHANNEL = 'memory:migrate-renderer-store'

/**
 * The renderer's IndexedDB values, already parsed. Only the memory keys are accepted. A key the
 * destination already holds a non-empty value for keeps that value, so a partial earlier run can
 * be finished by a later one without clobbering anything; an empty destination (absent, or the
 * `[]`/`{}`/`null` seed a memory write leaves behind) counts as missing and receives the legacy
 * value.
 */
export interface MemoryStoreMigrationCommand {
  values: Record<string, unknown>
}

export interface MemoryStoreMigrationResult {
  /** True when the destination already carries the run-once marker, so nothing was copied. */
  alreadyMigrated: boolean
  /** Keys whose legacy value the destination wrote and read back. */
  copied: string[]
  /** Keys the destination already holds a non-empty value for; the legacy value was not copied. */
  skippedExisting: string[]
  /**
   * The non-empty values the destination holds for the handed-over keys. A legacy copy may be
   * dropped only when the host copied it or already holds a value equal to it, so an
   * unconfirmed — or merely different — legacy copy survives in IndexedDB.
   */
  destinations: Record<string, unknown>
}
