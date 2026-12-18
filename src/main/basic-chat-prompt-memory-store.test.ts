import { MemoryService } from '@chatbox/core/application/memory'
import type { KeyValueStoragePort } from '@chatbox/core/ports'
import { createMessage } from '@shared/types'
import type { WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BasicChatPromptPreparer, createBasicChatPromptHostRepository } from './basic-chat-prompt-preparation'

/**
 * Slice 7l pass 3: main-host prompt preparation reads the main-owned memory store, so a memory
 * the user saves in the renderer's memory UI is in the very next Work Mode prompt. The renderer
 * half is wired through the exact wire path DesktopPlatform uses for these keys (verified key by
 * key in `src/renderer/platform/desktop-memory-store.test.ts`), and the host half is the
 * preparation the run service performs at the generation seam.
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

function rendererStorage(): Pick<KeyValueStoragePort, 'get' | 'set'> {
  return {
    get: async <T>(key: string): Promise<T | null> =>
      (handlers.get('getStoreValue')!(frameEvent, key) ?? null) as T | null,
    set: async (key: string, value: unknown) =>
      void handlers.get('setStoreValue')!(frameEvent, key, JSON.stringify(value))
  }
}

async function loadWiring() {
  const { registerGenericStoreHandlers } = await import('./desktop-settings-ipc')
  const { mainMemoryStorage } = await import('./memory-store')
  const { store } = await import('./store-node')
  registerGenericStoreHandlers(store as unknown as Parameters<typeof registerGenericStoreHandlers>[0])
  const storage = mainMemoryStorage()
  const preparer = new BasicChatPromptPreparer({
    repository: createBasicChatPromptHostRepository(storage),
  })
  return { preparer, ui: new MemoryService({ storage: rendererStorage() }) }
}

/** A Work Mode turn: the same preparation the main-host run service performs. */
function workModeTurn(session: { id: string; copilotId?: string }, settings = {}) {
  return {
    session,
    settings,
    messages: [createMessage('user', 'Start the task')],
    targetMsgIx: 1,
    effectiveAgentMode: 'on' as const,
    platform: 'win32' as const,
    globalMemoryState: { memoryEnabled: true, memoryStateToken: 'global-1' },
  }
}

beforeEach(() => {
  values.clear()
  handlers.clear()
})

describe('main-host prompt preparation reads the main-owned memory store', () => {
  it('includes a memory saved through the renderer memory UI in the next Work Mode prompt', async () => {
    const { preparer, ui } = await loadWiring()

    const added = await ui.addMemory('The user runs pnpm, never npm')
    expect(added.ok).toBe(true)

    const preparation = await preparer.prepare(workModeTurn({ id: 'session-1' }))

    expect(preparation.memoryScope).toEqual({ type: 'global' })
    expect(preparation.promptContextSnapshot?.memories.map((entry) => entry.content)).toEqual([
      'The user runs pnpm, never npm'
    ])
    expect(preparation.instructions).toContain('The user runs pnpm, never npm')
  })

  it('follows a copilot memory toggle the renderer made after the first preparation', async () => {
    const { preparer, ui } = await loadWiring()
    await ui.addMemory('global preference')

    const first = await preparer.prepare(workModeTurn({ id: 'session-1', copilotId: 'tutor' }))
    expect(first.memoryScope).toEqual({ type: 'global' })
    expect(first.instructions).toContain('global preference')

    // The renderer memory UI gives the copilot its own list and saves an entry there.
    await ui.enableCopilotMemory({ id: 'tutor', name: 'Tutor' })
    const scope = await ui.getCopilotMemorySelection('tutor')
    expect(scope.scope).toMatchObject({ type: 'copilot', copilotId: 'tutor' })
    await ui.addMemoryForScope(scope.scope, 'the student is learning Spanish')

    const second = await preparer.prepare(workModeTurn({ id: 'session-2', copilotId: 'tutor' }))

    expect(second.memoryScope).toMatchObject({ type: 'copilot', copilotId: 'tutor' })
    expect(second.promptContextSnapshot?.memories.map((entry) => entry.content)).toEqual([
      'the student is learning Spanish'
    ])
    expect(second.instructions).toContain('the student is learning Spanish')
    expect(second.instructions).not.toContain('global preference')
  })

  it('reloads the memory slice of a frozen snapshot when the renderer disables then re-enables memory', async () => {
    const { preparer, ui } = await loadWiring()
    await ui.addMemory('keep this fact')
    const first = await preparer.prepare(workModeTurn({ id: 'session-1' }))
    await ui.addMemory('added after the snapshot froze')

    const conversation = [
      createMessage('user', 'Start the task'),
      createMessage('assistant', 'working'),
      createMessage('user', 'continue'),
    ]
    const continuation = await preparer.prepare({
      ...workModeTurn({ id: 'session-1' }),
      settings: { sessionPromptContextSnapshot: first.promptContextSnapshot },
      messages: conversation,
      targetMsgIx: 3,
    })
    // An agent-mode snapshot whose memory state is unchanged stays frozen, as on the renderer.
    expect(continuation.promptContextSnapshot?.memories.map((entry) => entry.content)).toEqual([
      'keep this fact'
    ])

    // The user turns global memory off in Settings: the next turn drops the memories, and
    // turning it back on reloads the store's latest entries.
    const disabled = await preparer.prepare({
      ...workModeTurn({ id: 'session-1' }),
      settings: { sessionPromptContextSnapshot: continuation.promptContextSnapshot },
      targetMsgIx: 3,
      messages: conversation,
      globalMemoryState: { memoryEnabled: false, memoryStateToken: 'global-1' },
    })
    expect(disabled.promptContextSnapshot?.memories).toEqual([])
    expect(disabled.instructions).toBe('')

    const reEnabled = await preparer.prepare({
      ...workModeTurn({ id: 'session-1' }),
      settings: { sessionPromptContextSnapshot: disabled.promptContextSnapshot },
      targetMsgIx: 3,
      messages: conversation,
    })
    expect(reEnabled.promptContextSnapshot?.memories.map((entry) => entry.content)).toEqual([
      'keep this fact',
      'added after the snapshot froze'
    ])
    expect(reEnabled.instructions).toContain('added after the snapshot froze')
  })
})
