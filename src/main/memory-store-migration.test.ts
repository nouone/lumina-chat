import { AGENT_MEMORIES_STORAGE_KEY, COPILOT_MEMORIES_STORAGE_KEY } from '@chatbox/core/application/memory'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY, COPILOT_MEMORY_TOKENS_STORAGE_KEY } from '@chatbox/core/application/memory'
import { MEMORY_MAIN_STORE_MIGRATION_KEY, MEMORY_STORE_MIGRATION_CHANNEL } from '@shared/memory-store'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Slice 7l pass 2: the one-time handoff of the renderer's IndexedDB memory copies into the
 * main-owned store. The destination writes in one pass, confirms every value by reading it back,
 * and only then records the run-once marker — so a re-run is a no-op and a failed pass leaves the
 * destination exactly as the renderer expects it (retriable, nothing half-dropped).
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
    set: (key: string, value: unknown) => void values.set(key, value)
  }
}))

const memories = [{ id: 'm1', content: 'migrated fact', createdAt: 1 }]
const copilotMemories = { tutor: [{ id: 'c1', content: 'copilot fact', createdAt: 2 }] }
const owners = [{ id: 'tutor', name: 'Tutor' }]
const tokens = [{ id: 'tutor', token: 'tok-1', retirementToken: 'tok-1' }]
const legacyValues = {
  [AGENT_MEMORIES_STORAGE_KEY]: memories,
  [COPILOT_MEMORIES_STORAGE_KEY]: copilotMemories,
  [COPILOT_MEMORY_OWNERS_STORAGE_KEY]: owners,
  [COPILOT_MEMORY_TOKENS_STORAGE_KEY]: tokens
}

function loadMigration() {
  return import('./memory-store-migration')
}

async function migrate(valuesToCopy: Record<string, unknown>) {
  const { migrateRendererMemoryStore } = await loadMigration()
  return migrateRendererMemoryStore({ values: valuesToCopy })
}

beforeEach(() => {
  values.clear()
  handlers.clear()
})

describe('renderer memory store migration', () => {
  it('copies every memory key and records the run-once marker', async () => {
    const result = await migrate(legacyValues)

    expect(result).toEqual({
      alreadyMigrated: false,
      copied: Object.keys(legacyValues),
      skippedExisting: [],
      destinations: legacyValues
    })
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
    expect(values.get(COPILOT_MEMORIES_STORAGE_KEY)).toEqual(copilotMemories)
    expect(values.get(COPILOT_MEMORY_OWNERS_STORAGE_KEY)).toEqual(owners)
    expect(values.get(COPILOT_MEMORY_TOKENS_STORAGE_KEY)).toEqual(tokens)
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toMatchObject({ copied: Object.keys(legacyValues) })
  })

  it('is a no-op on re-run and never rewrites a value the host already owns', async () => {
    await migrate(legacyValues)
    const marker = structuredClone(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY))
    values.set(AGENT_MEMORIES_STORAGE_KEY, [{ id: 'm1', content: 'edited on main', createdAt: 1 }])

    const rerun = await migrate({ [AGENT_MEMORIES_STORAGE_KEY]: [{ id: 'x', content: 'stale renderer copy', createdAt: 0 }] })

    expect(rerun).toEqual({
      alreadyMigrated: true,
      copied: [],
      skippedExisting: [],
      destinations: { [AGENT_MEMORIES_STORAGE_KEY]: [{ id: 'm1', content: 'edited on main', createdAt: 1 }] }
    })
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual([{ id: 'm1', content: 'edited on main', createdAt: 1 }])
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toEqual(marker)
  })

  it('keeps a destination value for a key it already has and still finishes the pass', async () => {
    values.set(AGENT_MEMORIES_STORAGE_KEY, memories)

    const result = await migrate(legacyValues)

    expect(result.alreadyMigrated).toBe(false)
    expect(result.skippedExisting).toEqual([AGENT_MEMORIES_STORAGE_KEY])
    expect(result.copied).toEqual([
      COPILOT_MEMORIES_STORAGE_KEY,
      COPILOT_MEMORY_OWNERS_STORAGE_KEY,
      COPILOT_MEMORY_TOKENS_STORAGE_KEY
    ])
    expect(result.destinations).toEqual(legacyValues)
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  })

  it('copies over an empty destination seed instead of treating it as an existing value', async () => {
    // The UI wrote a memory before the handoff ran, so the store holds the empty defaults.
    values.set(AGENT_MEMORIES_STORAGE_KEY, [])
    values.set(COPILOT_MEMORIES_STORAGE_KEY, {})
    values.set(COPILOT_MEMORY_OWNERS_STORAGE_KEY, null)

    const result = await migrate(legacyValues)

    expect(result.copied).toEqual(Object.keys(legacyValues))
    expect(result.skippedExisting).toEqual([])
    expect(result.destinations).toEqual(legacyValues)
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
    expect(values.get(COPILOT_MEMORIES_STORAGE_KEY)).toEqual(copilotMemories)
    expect(values.get(COPILOT_MEMORY_OWNERS_STORAGE_KEY)).toEqual(owners)
  })

  it('reports no destination value for a key neither side holds', async () => {
    const result = await migrate({ [AGENT_MEMORIES_STORAGE_KEY]: [] })

    expect(result.copied).toEqual([AGENT_MEMORIES_STORAGE_KEY])
    expect(result.destinations).toEqual({ [AGENT_MEMORIES_STORAGE_KEY]: [] })
  })

  it('treats an empty handoff as a completed migration', async () => {
    const result = await migrate({})

    expect(result).toEqual({ alreadyMigrated: false, copied: [], skippedExisting: [], destinations: {} })
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toMatchObject({ copied: [], skippedExisting: [] })
  })

  it('leaves the marker unwritten when a written value cannot be read back, so the renderer keeps its copy', async () => {
    const { store } = await import('./store-node')
    const write = store.set
    // A store that accepts the write but cannot serve it back (the interrupted-write case).
    store.set = () => {}
    await expect(migrate(legacyValues)).rejects.toThrow('could not confirm')
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toBeUndefined()
    store.set = write
  })

  it('rejects a key outside the memory store', async () => {
    await expect(migrate({ 'agent-soul': { content: 'not a memory' } })).rejects.toThrow(
      'Unsupported memory storage key'
    )
    expect(values.has('agent-soul')).toBe(false)
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toBeUndefined()
  })

  it('rejects a payload whose values are not an object', async () => {
    await expect(migrate([memories] as unknown as Record<string, unknown>)).rejects.toThrow('object of memory values')
    expect(values.get(MEMORY_MAIN_STORE_MIGRATION_KEY)).toBeUndefined()
  })

  it('answers only the main application window', async () => {
    const { registerMemoryStoreMigrationHandler } = await loadMigration()
    const owner = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false }) as unknown as WebContents
    registerMemoryStoreMigrationHandler(() => owner)
    const handle = handlers.get(MEMORY_STORE_MIGRATION_CHANNEL)!
    const event = { sender: owner, senderFrame: owner.mainFrame }

    expect(() => handle({ sender: {}, senderFrame: owner.mainFrame }, { values: legacyValues })).toThrow(
      'main application window'
    )
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toBeUndefined()
    expect(handle(event, { values: legacyValues })).toMatchObject({ alreadyMigrated: false })
    expect(values.get(AGENT_MEMORIES_STORAGE_KEY)).toEqual(memories)
  })
})
