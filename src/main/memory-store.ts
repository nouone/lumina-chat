import type { KeyValueStoragePort } from '@chatbox/core/ports'
import { isMainOwnedMemoryKey } from '@shared/memory-store'
import { store } from './store-node'

/**
 * The one durable memory store on desktop (Slice 7l pass 1): the main process's per-user
 * configuration store (`config.json`, `store-node.ts`). It is the store main already owns for
 * per-user data — it carries `configs` plus every generic non-settings key the renderer sends
 * through the generic store channel, it is covered by the config backup loop, and credential
 * sanitization preserves its non-credential keys — so the memory values need no new file, no
 * new format and no second copy. Both `@chatbox/core` MemoryService instances (the renderer's
 * UI mirror and the main-host prompt repository) resolve the same keys here.
 *
 * Reads accept any key: this is the same durable store the generic store channel exposes, and
 * the prompt host repository also reads the Soul record through this port, so a value that has
 * never been written is simply absent. Writes are restricted to the memory keys, so an
 * unrelated key can never be silently parked here by a memory write path.
 */
export function mainMemoryStorage(): Pick<KeyValueStoragePort, 'get' | 'set'> {
  return {
    get: async <T>(key: string): Promise<T | null> => (store.get(key) ?? null) as T | null,
    set: async <T>(key: string, value: T): Promise<void> => {
      if (!isMainOwnedMemoryKey(key)) throw new Error(`Unsupported memory storage key: ${key}`)
      ;(store.set as (key: string, value: unknown) => void)(key, value)
    }
  }
}
