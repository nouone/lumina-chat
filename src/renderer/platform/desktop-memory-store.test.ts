import type { ElectronIPC } from '@shared/electron-types'
import { AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY } from '@chatbox/core/application/memory'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY, COPILOT_MEMORY_TOKENS_STORAGE_KEY } from '@chatbox/core/application/memory'
import { MEMORY_MAIN_STORE_MIGRATION_KEY } from '@shared/memory-store'
import { beforeEach, expect, it, vi } from 'vitest'
import DesktopPlatform from './desktop_platform'

/**
 * Slice 7l pass 1: the memory feature's durable keys are main-owned, so every memory read and
 * write crosses the generic store channel instead of the renderer's IndexedDB keyspace. These
 * cases pin that routing per key and keep the untouched keys (a plain IndexedDB key and the
 * config-file keys) exactly as they were.
 */

const { invoke, indexedDBValues } = vi.hoisted(() => ({
  invoke: vi.fn(),
  indexedDBValues: new Map<string, string>()
}))

vi.mock('localforage', () => ({
  default: {
    createInstance: () => ({
      setItem: (key: string, value: string) => {
        indexedDBValues.set(key, value)
        return Promise.resolve(undefined)
      },
      getItem: (key: string) => Promise.resolve(indexedDBValues.get(key) ?? null),
      removeItem: (key: string) => {
        indexedDBValues.delete(key)
        return Promise.resolve(undefined)
      },
      keys: () => Promise.resolve([...indexedDBValues.keys()]),
      iterate: (callback: (value: string, key: string) => void) => {
        for (const [key, value] of indexedDBValues) callback(value, key)
        return Promise.resolve(undefined)
      }
    })
  }
}))

const platform = () => new DesktopPlatform({ invoke } as unknown as ElectronIPC)

beforeEach(() => {
  invoke.mockReset()
  indexedDBValues.clear()
  invoke.mockResolvedValue(null)
})

it.each([
  AGENT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  MEMORY_MAIN_STORE_MIGRATION_KEY
])('routes %s to the main store for both reads and writes', async (key) => {
  const memories = [{ id: 'm1', content: 'shared', createdAt: 1 }]
  invoke.mockImplementation((channel: string, requestedKey?: string) =>
    Promise.resolve(channel === 'getStoreValue' && requestedKey === key ? memories : null)
  )

  await expect(platform().getStoreValue(key)).resolves.toEqual(memories)
  expect(invoke).toHaveBeenCalledWith('getStoreValue', key)

  await platform().setStoreValue(key, memories)
  expect(invoke).toHaveBeenCalledWith('setStoreValue', key, JSON.stringify(memories))
  expect(indexedDBValues.size).toBe(0)

  await platform().delStoreValue(key)
  expect(invoke).toHaveBeenCalledWith('delStoreValue', key)
})

it('keeps a non-memory key in the renderer keyspace and the config keys in the file store', async () => {
  // The generic store channel answers with the stored value itself, and the file-store
  // branch returns it verbatim — unchanged behavior for the config keys.
  invoke.mockResolvedValue({ uuid: 'device' })

  await platform().setStoreValue('agent-memories-auto-scan-done', true)
  expect(indexedDBValues.get('agent-memories-auto-scan-done')).toBe('true')
  expect(invoke).not.toHaveBeenCalled()

  await platform().setStoreValue('configs', { uuid: 'device' })
  expect(invoke).toHaveBeenCalledWith('setStoreValue', 'configs', JSON.stringify({ uuid: 'device' }))
  expect(await platform().getStoreValue('configs')).toEqual({ uuid: 'device' })
  expect(indexedDBValues.has('configs')).toBe(false)
})
