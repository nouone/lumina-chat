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
 * The renderer's IndexedDB values, already parsed. Only the memory keys are accepted; a key
 * the destination store already has keeps the destination value, so a partial earlier run can
 * be finished by a later one without clobbering anything.
 */
export interface MemoryStoreMigrationCommand {
  values: Record<string, unknown>
}

export interface MemoryStoreMigrationResult {
  /** True when the destination already carries the run-once marker, so nothing was read or written. */
  alreadyMigrated: boolean
  copied: string[]
  /** Keys the destination already had; the renderer copy is stale and may be dropped. */
  skippedExisting: string[]
}
