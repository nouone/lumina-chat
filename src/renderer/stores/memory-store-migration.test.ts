import { AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY } from '@chatbox/core/application/memory'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY, COPILOT_MEMORY_TOKENS_STORAGE_KEY } from '@chatbox/core/application/memory'
import { MAIN_OWNED_MEMORY_KEYS, MEMORY_MAIN_STORE_MIGRATION_KEY, MEMORY_STORE_MIGRATION_CHANNEL } from '@shared/memory-store'
import { isEqual } from 'lodash'
import { beforeEach, expect, it, vi } from 'vitest'

/**
 * Slice 7l pass 2 (renderer half): the one-time handoff reads the four durable memory keys out
 * of the renderer's IndexedDB keyspace, hands them to the host in one call, and only drops a
 * legacy copy once the host has confirmed *that value* — by copying it or by already holding an
 * equal one. A host that skipped a key while holding a different value never causes a loss.
 */

const { indexedDBValues, invoke, hostValues } = vi.hoisted(() => ({
  indexedDBValues: new Map<string, unknown>(),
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

/** True for the empty defaults a memory write leaves behind before any memory exists. */
function isEmptySeed(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as object).length === 0
  return false
}

/**
 * The host answer, derived from the payload exactly as the main-side handler does: an empty or
 * absent destination receives the legacy value, a non-empty one is kept and reported so the
 * renderer can decide whether its copy is safe to drop.
 */
function hostAnswers({ fail = false } = {}) {
  invoke.mockImplementation((_channel: string, command: { values: Record<string, unknown> }) => {
    if (fail) return Promise.reject(new Error('host unavailable'))
    if (hostValues.get(MEMORY_MAIN_STORE_MIGRATION_KEY)) {
      const destinations = Object.fromEntries(
        Object.keys(command.values)
          .filter((key) => hostValues.get(key) !== undefined)
          .map((key) => [key, hostValues.get(key)])
      )
      return Promise.resolve({ alreadyMigrated: true, copied: [], skippedExisting: [], destinations })
    }
    const copied: string[] = []
    const skippedExisting: string[] = []
    for (const [key, value] of Object.entries(command.values)) {
      if (isEmptySeed(hostValues.get(key))) {
        hostValues.set(key, value)
        copied.push(key)
      } else {
        skippedExisting.push(key)
      }
    }
    const destinations = Object.fromEntries(
      Object.keys(command.values)
        .filter((key) => hostValues.get(key) !== undefined)
        .map((key) => [key, hostValues.get(key)])
    )
    hostValues.set(MEMORY_MAIN_STORE_MIGRATION_KEY, { migratedAt: 1, copied, skippedExisting })
    return Promise.resolve({ alreadyMigrated: false, copied, skippedExisting, destinations })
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
  expect(report.retained).toEqual([])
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
  hostAnswers({ fail: true })

  const report = await migrate()

  expect(report.failed).toBe('host unavailable')
  expect(report.dropped).toEqual([])
  expect(report.retained).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(indexedDBValues.get(AGENT_MEMORIES_STORAGE_KEY)).toBe(JSON.stringify(memories))
})

it('recovers after a failed first handoff: the empty store the UI seeded is overwritten, then the copy is dropped', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })
  hostAnswers({ fail: true })

  const first = await migrate()
  expect(first.failed).toBe('host unavailable')
  expect(indexedDBValues.get(AGENT_MEMORIES_STORAGE_KEY)).toBe(JSON.stringify(memories))

  // Launches between the two attempts: the renderer writes through to the main store, which now
  // holds the empty default for a memory list that has not been used yet.
  hostValues.set(AGENT_MEMORIES_STORAGE_KEY, [])
  hostValues.set(COPILOT_MEMORIES_STORAGE_KEY, {})
  hostAnswers()

  const second = await migrate()

  expect(second.copied).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(second.retained).toEqual([])
  expect(hostValues.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  expect(indexedDBValues.size).toBe(0)
})

it('keeps the legacy copy when the host holds a different, non-empty value', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })
  hostValues.set(AGENT_MEMORIES_STORAGE_KEY, [{ id: 'other', content: 'written on main', createdAt: 9 }])
  hostAnswers()

  const report = await migrate()

  expect(report).toMatchObject({ copied: [], skippedExisting: [AGENT_MEMORIES_STORAGE_KEY] })
  expect(report.dropped).toEqual([])
  expect(report.retained).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(hostValues.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual([{ id: 'other', content: 'written on main', createdAt: 9 }])
  expect(indexedDBValues.get(AGENT_MEMORIES_STORAGE_KEY)).toBe(JSON.stringify(memories))
})

it('drops the legacy copy once the host already holds an equal value', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })
  hostValues.set(AGENT_MEMORIES_STORAGE_KEY, structuredClone(memories))
  hostAnswers()

  const report = await migrate()

  expect(report.dropped).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(report.retained).toEqual([])
  expect(indexedDBValues.size).toBe(0)
})

it('drops only the confirmed copies after a host that already completed the migration', async () => {
  seedIndexedDB({
    [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories,
    [COPILOT_MEMORY_OWNERS_STORAGE_KEY]: [{ id: 'tutor', name: 'Tutor' }]
  })
  hostValues.set(MEMORY_MAIN_STORE_MIGRATION_KEY, { migratedAt: 1, copied: [], skippedExisting: [] })
  hostValues.set(COPILOT_MEMORIES_STORAGE_KEY, structuredClone(copilotMemories))
  hostValues.set(COPILOT_MEMORY_OWNERS_STORAGE_KEY, [{ id: 'other', name: 'Other' }])
  hostAnswers()

  const report = await migrate()

  expect(report.alreadyMigrated).toBe(true)
  expect(report.dropped).toEqual([COPILOT_MEMORIES_STORAGE_KEY])
  expect(report.retained).toEqual([COPILOT_MEMORY_OWNERS_STORAGE_KEY])
  expect(indexedDBValues.has(COPILOT_MEMORIES_STORAGE_KEY)).toBe(false)
  expect(indexedDBValues.get(COPILOT_MEMORY_OWNERS_STORAGE_KEY)).toBe(
    JSON.stringify([{ id: 'tutor', name: 'Tutor' }])
  )
})

it('is a no-op on re-run and never deletes a legacy value the host does not hold', async () => {
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })
  hostAnswers()

  const first = await migrate()
  expect(first.dropped).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(indexedDBValues.size).toBe(0)

  // A later launch finds a copy the destination never received (an interrupted earlier write),
  // while the destination has moved on to its own value.
  seedIndexedDB({ [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories })
  hostValues.set(COPILOT_MEMORIES_STORAGE_KEY, { other: [{ id: 'x', content: 'main-only', createdAt: 5 }] })

  const rerun = await migrate()

  expect(rerun.alreadyMigrated).toBe(true)
  expect(rerun.copied).toEqual([])
  expect(rerun.dropped).toEqual([])
  expect(rerun.retained).toEqual([COPILOT_MEMORIES_STORAGE_KEY])
  expect(hostValues.get(COPILOT_MEMORIES_STORAGE_KEY)).toEqual({ other: [{ id: 'x', content: 'main-only', createdAt: 5 }] })
  expect(indexedDBValues.get(COPILOT_MEMORIES_STORAGE_KEY)).toBe(JSON.stringify(copilotMemories))
  // Nothing else about the destination changed beyond the marker written by the first pass.
  expect(isEqual([...hostValues.keys()].sort(), [MEMORY_MAIN_STORE_MIGRATION_KEY, AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY].sort())).toBe(true)
})

it('clears a stored value the memory service could never have read', async () => {
  indexedDBValues.set(AGENT_MEMORIES_STORAGE_KEY, 'not json at all')
  hostAnswers()

  const report = await migrate()

  expect(report.copied).toEqual([])
  expect(report.dropped).toEqual([AGENT_MEMORIES_STORAGE_KEY])
  expect(report.retained).toEqual([])
  expect(invoke).toHaveBeenCalledWith(MEMORY_STORE_MIGRATION_CHANNEL, { values: {} })
  expect(indexedDBValues.size).toBe(0)
})

it('does nothing without the desktop host bridge', async () => {
  vi.stubGlobal('window', {})
  seedIndexedDB({ [AGENT_MEMORIES_STORAGE_KEY]: memories })

  const report = await migrate()

  expect(report.dropped).toEqual([])
  expect(report.retained).toEqual([])
  expect(report.failed).toBeUndefined()
  expect(invoke).not.toHaveBeenCalled()
  expect(indexedDBValues.size).toBe(1)
})
