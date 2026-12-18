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
