import { AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY } from '@chatbox/core/application/memory'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY, COPILOT_MEMORY_TOKENS_STORAGE_KEY } from '@chatbox/core/application/memory'
import { MAIN_OWNED_MEMORY_KEYS, MEMORY_STORE_MIGRATION_CHANNEL } from '@shared/memory-store'
import { beforeEach, expect, it, vi } from 'vitest'

/**
 * Slice 7l pass 2 (renderer half): the one-time handoff reads the four durable memory keys out
 * of the renderer's IndexedDB keyspace, hands them to the host in one call, and only drops each
 * legacy copy once the host has confirmed the write — so a failed call keeps every memory
 * available for the next launch.
 */

const { indexedDBValues, invoke, hostValues } = vi.hoisted(() => ({
  indexedDBValues: new Map<string, string>(),
  invoke: vi.fn(),
  hostValues: new Map<string, unknown>()
}))

vi.mock('localforage', () => ({
  default: {
    createInstance: () => ({
      getItem: (key: string) => Promise.resolve(indexedDBValues.get(key) ?? null),
      removeItem: (key: string) => {
        indexedDBValues.delete(key)
        return Promise.resolve(undefined)
      }
    })
  }
}))

vi.mock('@/platform', () => ({ default: { type: 'desktop' } }))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))

const memories = [{ id: 'm1', content: 'migrated fact', createdAt: 1 }]
const copilotMemories = { tutor: [{ id: 'c1', content: 'copilot fact', createdAt: 2 }] }

/** The host answer, derived from the payload exactly as the main-side handler does. */
function hostAnswers({ alreadyMigrated = false, existing = [] as string[] } = {}) {
  invoke.mockImplementation((_channel: string, command: { values: Record<string, unknown> }) => {
    if (alreadyMigrated) return Promise.resolve({ alreadyMigrated: true, copied: [], skippedExisting: [] })
    const copied: string[] = []
    const skippedExisting: string[] = []
    for (const [key, value] of Object.entries(command.values)) {
      if (hostValues.has(key)) skippedExisting.push(key)
      else {
        hostValues.set(key, value)
        copied.push(key)
      }
    }
    return Promise.resolve({ alreadyMigrated: false, copied, skippedExisting })
  })
}

function seedIndexedDB(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) indexedDBValues.set(key, JSON.stringify(value))
}

async function migrate() {
  const { migratePersistedMemoriesToMainStore } = await import('./memory-store-migration')
  return migratePersistedMemoriesToMainStore()
}

beforeEach(() => {
  vi.resetModules()
  indexedDBValues.clear()
  hostValues.clear()
  invoke.mockReset()
  vi.stubGlobal('window', { electronAPI: { invoke } })
})

it('hands every stored memory value to the host and drops each copy once confirmed', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories, [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories })
  hostAnswers()

  const report = await migrate()

  expect(invoke).toHaveBeenCalledWith(MEMORY_STORE_MIGRATION_CHANNEL, {
    values: { [AGENT_MEMORIES_STORAGE_KEY]: memories, [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories }
  })
  expect(report.copied).toEqual([AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY])
  expect(report.dropped.sort()).toEqual([AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY].sort())
  expect(hostValues.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  expect(indexedDBValues.size).toBe(0)
})

it('reads only the four durable memory keys', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories, 'agent-memories-auto-scan-done': true })
  hostAnswers()

  await migrate()

  const payload = invoke.mock.calls[0][1] as { values: Record<string, unknown> }
  expect(Object.keys(payload.values)).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(MAIN_OWNED_MEMORY_KEYS).toHaveLength(4)
  // The untouched scan-marker key is renderer-local, so it stays behind.
  expect(indexedDBValues.has('agent-memories-auto-scan-done')).toBe(true)
})

it('keeps every legacy copy when the host call fails, so the next launch retries', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })
  invoke.mockRejectedValue(new Error('host unavailable'))

  const report = await migrate()

  expect(report.failed).toBe('host unavailable')
  expect(report.dropped).toEqual([])
  expect(indexedDBValues.get(AGENT_MEMORIES_STORAGE_KEY)).toBe(JSON.stringify(memories))
})

it('drops the legacy copy the host kept for itself', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: [{ id: 'stale', content: 'stale', createdAt: 0 }] })
  hostValues.set(AGENT_MEMORIES_STORAGE_KEY, memories)
  hostAnswers()

  const report = await migrate()

  expect(report).toMatchObject({ copied: [], skippedExisting: [AGENT_MEMORIES_STORAGE_KEY] })
  expect(report.dropped).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(hostValues.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  expect(indexedDBValues.size).toBe(0)
})

it('clears the legacy copies after a host that already completed the migration', async () => {
  seedIndexedDB({ [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories })
  hostAnswers({ alreadyMigrated: true })

  const report = await migrate()

  expect(report.alreadyMigrated).toBe(true)
  expect(report.dropped).toEqual([COPILOT_MEMORIES_STORAGE_KEY])
  expect(indexedDBValues.size).toBe(0)
})

it('clears a stored value the memory service could never have read', async () => {
  indexedDBValues.set(AGENT_MEMORIES_STORAGE_KEY, 'not json at all')
  hostAnswers()

  const report = await migrate()

  expect(report.copied).toEqual([])
  expect(report.dropped).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(invoke).toHaveBeenCalledWith(MEMORY_STORE_MIGRATION_CHANNEL, { values: {} })
  expect(indexedDBValues.size).toBe(0)
})

it('does nothing without the desktop host bridge', async () => {
  vi.stubGlobal('window', {})
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })

  const report = await migrate()

  expect(report.dropped).toEqual([])
  expect(report.failed).toBeUndefined()
  expect(invoke).not.toHaveBeenCalled()
  expect(indexedDBValues.size).toBe(1)
})
