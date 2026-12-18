import { AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY } from '@chatbox/core/application/memory'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY, COPILOT_MEMORY_TOKENS_STORAGE_KEY } from '@chatbox/core/application/memory'
import { describe, expect, it, vi } from 'vitest'

/**
 * Slice 7l pass 1: main owns the durable memory store. These cases pin the two properties the
 * cutover depends on — the renderer's generic store channel and the main-host memory port are
 * the same store, and the memory keys are the only keys a memory write may create there.
 */

const { values, handlers } = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
      handlers.set(channel, handler)
  }
}))

vi.mock('./store-node', () => ({
  store: {
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => void values.set(key, value),
    delete: (key: string) => void values.delete(key),
    get store() {
      return Object.fromEntries(values)
    },
    set store(value: Record<string, unknown>) {
      values.clear()
      for (const [key, entry] of Object.entries(value)) values.set(key, entry)
    }
  }
}))

const memories = [{ id: 'm1', content: 'shares one store', createdAt: 1 }]

async function loadStore() {
  const { registerGenericStoreHandlers } = await import('./desktop-settings-ipc')
  const { mainMemoryStorage } = await import('./memory-store')
  const { store } = await import('./store-node')
  registerGenericStoreHandlers(store as unknown as Parameters<typeof registerGenericStoreHandlers>[0])
  return mainMemoryStorage()
}

describe('main-owned memory store', () => {
  it('reads the values the renderer wrote through the generic store channel', async () => {
    const storage = await loadStore()
    expect(await storage.get(AGENT_MEMORIES_STORAGE_KEY)).toBeNull()

    handlers.get('setStoreValue')?.({}, AGENT_MEMORIES_STORAGE_KEY, JSON.stringify(memories))

    expect(await storage.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  })

  it.each([
    AGENT_MEMORIES_STORAGE_KEY,
    COPILOT_MEMORIES_STORAGE_KEY,
    COPILOT_MEMORY_OWNERS_STORAGE_KEY,
    COPILOT_MEMORY_TOKENS_STORAGE_KEY
  ])('writes %s to the same store the generic channel exposes', async (key) => {
    const storage = await loadStore()
    await storage.set(key, memories)
    expect(values.get(key)).toEqual(memories)
    expect(handlers.get('getStoreValue')?.({}, key)).toEqual(memories)
  })

  it('rejects a write for a key outside the memory store', async () => {
    const storage = await loadStore()
    await expect(storage.set('agent-soul', { content: 'x' })).rejects.toThrow('Unsupported memory storage key')
    expect(values.has('agent-soul')).toBe(false)
  })
})
