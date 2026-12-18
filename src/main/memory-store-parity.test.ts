import { MemoryService } from '@chatbox/core/application/memory'
import type { KeyValueStoragePort } from '@chatbox/core/ports'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Slice 7l pass 2: after the cutover, the renderer and the main host resolve one memory store.
 * The renderer side is reproduced through the exact wire path DesktopPlatform uses for the
 * main-owned keys (verified key by key in `src/renderer/platform/desktop-memory-store.test.ts`):
 * the generic store channel, JSON-serialized. The main side is the prompt repository's own port.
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
    set store(next: Record<string, unknown>) {
      values.clear()
      for (const [key, value] of Object.entries(next)) values.set(key, value)
    }
  }
}))

const owner = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false }) as unknown as WebContents
const frameEvent = { sender: owner, senderFrame: owner.mainFrame }

/** The renderer's storage port: DesktopPlatform routes the memory keys to these handlers. */
function rendererStorage(): Pick<KeyValueStoragePort, 'get' | 'set'> {
  return {
    get: async <T>(key: string): Promise<T | null> => (handlers.get('getStoreValue')!(frameEvent, key) ?? null) as T | null,
    set: async (key: string, value: unknown) => void handlers.get('setStoreValue')!(frameEvent, key, JSON.stringify(value))
  }
}

async function loadStores() {
  const { registerGenericStoreHandlers } = await import('./desktop-settings-ipc')
  const { registerMemoryStoreMigrationHandler } = await import('./memory-store-migration')
  const { mainMemoryStorage } = await import('./memory-store')
  const { store } = await import('./store-node')
  registerGenericStoreHandlers(store as unknown as Parameters<typeof registerGenericStoreHandlers>[0])
  registerMemoryStoreMigrationHandler(() => owner)
  return mainMemoryStorage()
}

beforeEach(() => {
  values.clear()
  handlers.clear()
})

describe('one memory store for both hosts', () => {
  it('shows a renderer-side memory in the main-side store and service', async () => {
    const mainStorage = await loadStores()
    const renderer = new MemoryService({ storage: rendererStorage() })

    const added = await renderer.addMemory('prefers terse answers')
    expect(added.ok).toBe(true)

    const main = new MemoryService({ storage: mainStorage })
    expect((await main.listMemories()).map((entry) => entry.content)).toEqual(['prefers terse answers'])
    expect((await renderer.listMemories()).map((entry) => entry.content)).toEqual(['prefers terse answers'])
  })

  it('routes a copilot memory list and its preferences through the same store', async () => {
    const mainStorage = await loadStores()
    const renderer = new MemoryService({ storage: rendererStorage() })
    await renderer.enableCopilotMemory({ id: 'tutor', name: 'Tutor' })
    const selection = await renderer.getCopilotMemorySelection('tutor')
    await renderer.addMemoryForScope(selection.scope, 'answer in pirate slang')

    const main = new MemoryService({ storage: mainStorage })
    expect((await main.listMemoriesForScope(selection.scope)).map((entry) => entry.content)).toEqual([
      'answer in pirate slang'
    ])
    expect(await main.readCopilotMemoryEnabled('tutor')).toBe(true)
  })

  it('shows a main-side write in the renderer service', async () => {
    const mainStorage = await loadStores()
    const main = new MemoryService({ storage: mainStorage })
    await main.addMemory('written while the renderer was closed')

    const renderer = new MemoryService({ storage: rendererStorage() })
    expect((await renderer.listMemories()).map((entry) => entry.content)).toEqual([
      'written while the renderer was closed'
    ])
  })

  it('feeds the migrated IndexedDB values straight into the main-side service', async () => {
    const mainStorage = await loadStores()
    // Exactly what the renderer's one-time handoff sends: the values it read out of IndexedDB.
    const legacyValues = {
      'agent-memories': [{ id: 'm1', content: 'saved in IndexedDB before the cutover', createdAt: 1 }],
      'copilot-memory-owners': [{ id: 'tutor', name: 'Tutor' }],
      'copilot-memory-state-tokens': [{ id: 'tutor', token: 'tok-1', retirementToken: 'tok-1' }],
      'copilot-memories': { tutor: [{ id: 'c1', content: 'copilot fact', createdAt: 2 }] }
    }

    const result = handlers.get('memory:migrate-renderer-store')!(frameEvent, { values: legacyValues })
    expect(result).toMatchObject({ alreadyMigrated: false, copied: Object.keys(legacyValues) })

    const main = new MemoryService({ storage: mainStorage })
    expect((await main.listMemories()).map((entry) => entry.content)).toEqual([
      'saved in IndexedDB before the cutover'
    ])
    const scope = await main.getCopilotMemorySelection('tutor')
    expect(scope.scope).toMatchObject({ type: 'copilot', copilotId: 'tutor' })
    expect((await main.listMemoriesForScope(scope.scope)).map((entry) => entry.content)).toEqual(['copilot fact'])

    // A renderer that starts after the cutover reads the same migrated values.
    const renderer = new MemoryService({ storage: rendererStorage() })
    expect((await renderer.listMemories()).map((entry) => entry.content)).toEqual([
      'saved in IndexedDB before the cutover'
    ])
  })
})
