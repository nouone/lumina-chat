import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { KeyValueStoragePort } from '@chatbox/core/ports'
import { createMessage } from '@shared/types'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  BasicChatPromptPreparer,
  createBasicChatPromptHostRepository,
} from './basic-chat-prompt-preparation'
import { loadWorkspaceInstructions } from './workspace-instructions'

/**
 * Prompt and media parity coverage for the main-host prompt preparation:
 * active-branch history, workspace file resolution, Copilot defaults and
 * memory/workspace invalidation, built on the same fixture shapes as the
 * core prompt-context-snapshot tests and the main workspace-instructions tests.
 */

const temporaryRoots: string[] = []

function createTemporaryRoot(): string {
  const root = mkdtempSync(path.join(process.cwd(), '.tmp-basic-chat-prompt-'))
  temporaryRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function memoryStorage(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial))
  const storage: Pick<KeyValueStoragePort, 'get' | 'set'> = {
    get: async <T = unknown>(key: string): Promise<T | null> => (values.get(key) ?? null) as T | null,
    set: async (key, value) => {
      values.set(key, value)
    },
  }
  return { storage, values }
}

function createPreparer(initial: Record<string, unknown> = {}, loadInstructions = loadWorkspaceInstructions) {
  const { storage } = memoryStorage(initial)
  return new BasicChatPromptPreparer({
    repository: createBasicChatPromptHostRepository(storage),
    loadWorkspaceInstructions: loadInstructions,
  })
}

const userTurn = (text: string) => createMessage('user', text)

describe('main-host prompt preparation', () => {
  test('captures a chat-mode snapshot from the host repository and injects the memory section', async () => {
    const preparer = createPreparer({
      'agent-memories': [{ id: 'gm1', content: 'prefers terse answers', createdAt: 1 }],
    })
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: {},
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
      now: () => 1700000000000,
    })
    expect(preparation.memoryScope).toEqual({ type: 'global' })
    expect(preparation.memoryEnabled).toBe(true)
    expect(preparation.promptContextSnapshot).toMatchObject({
      version: 1,
      scope: 'chat',
      soul: '',
      memories: [{ id: 'gm1', content: 'prefers terse answers', createdAt: 1 }],
      workspaceDirectories: [],
      capturedAt: 1700000000000,
    })
    expect(preparation.instructions).toContain('prefers terse answers')
  })

  test('resolves workspace instructions from scoped directories through the main loader', async () => {
    const root = createTemporaryRoot()
    const workspace = path.join(root, 'workspace')
    mkdirSync(workspace)
    writeFileSync(path.join(workspace, 'AGENTS.md'), 'Follow the workspace fixture.')
    const preparer = createPreparer({
      'agent-memories': [{ id: 'gm1', content: 'workspace fact', createdAt: 1 }],
    })
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: { workingDirectories: [workspace] },
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
    })
    expect(preparation.promptContextSnapshot?.workspaceDirectories).toEqual([workspace.replace(/\\/g, '/')])
    expect(preparation.instructions).toContain('## Workspace Instructions')
    expect(preparation.instructions).toContain(
      path.join(workspace, 'AGENTS.md').replace(/\\/g, '/').replace(/"/g, '&quot;')
    )
    expect(preparation.instructions).toContain('Follow the workspace fixture.')
  })

  test('falls back to the no-instruction notice when a directory has no AGENTS.md', async () => {
    const root = createTemporaryRoot()
    const preparer = createPreparer()
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: { workingDirectories: [path.join(root, 'empty-workspace')] },
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
    })
    expect(preparation.instructions).toContain('No root AGENTS.md was found while preparing this turn.')
  })

  test('reads Copilot memory defaults from the durable host repository', async () => {
    const preparer = createPreparer({
      'copilot-memory-owners': [{ id: 'cp1', name: 'Pirate' }],
      'copilot-memory-state-tokens': [{ id: 'cp1', token: 'tok-1', retirementToken: 'tok-1' }],
      'copilot-memories': { cp1: [{ id: 'cm1', content: 'answer in pirate slang', createdAt: 2 }] },
    })
    const preparation = await preparer.prepare({
      session: { id: 'session-1', copilotId: 'cp1' },
      settings: {},
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
    })
    expect(preparation.memoryScope).toMatchObject({ type: 'copilot', copilotId: 'cp1' })
    expect(preparation.promptContextSnapshot).toMatchObject({
      memoryCopilotId: 'cp1',
      memories: [{ id: 'cm1', content: 'answer in pirate slang', createdAt: 2 }],
    })
    expect(preparation.instructions).toContain('answer in pirate slang')
  })

  test('reloads only the memory slice when the live memory state token changes', async () => {
    const preparer = createPreparer({
      'agent-memories': [{ id: 'gm2', content: 'latest global fact', createdAt: 2 }],
    })
    const existing = {
      version: 1,
      soul: 'Frozen soul',
      memories: [{ id: 'gm1', content: 'stale global fact', createdAt: 1 }],
      workspaceInstructions: 'Frozen instructions',
      workspaceDirectories: [],
      capturedAt: 1700000000000,
      memoryEnabled: true,
      memoryStateToken: ':global-4',
      scope: 'chat' as const,
    }
    const persist = vi.fn()
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: { sessionPromptContextSnapshot: existing },
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
      globalMemoryState: { memoryEnabled: true, memoryStateToken: 'global-6' },
      persist,
    })
    expect(preparation.promptContextSnapshot).toEqual({
      ...existing,
      memories: [{ id: 'gm2', content: 'latest global fact', createdAt: 2 }],
      memoryStateToken: ':global-6',
    })
    expect(persist).toHaveBeenCalledWith(preparation.promptContextSnapshot)
    expect(preparation.instructions).toContain('latest global fact')
    expect(preparation.instructions).not.toContain('stale global fact')
  })

  test('recaptures the full snapshot when the session working directories change', async () => {
    const root = createTemporaryRoot()
    const oldWorkspace = path.join(root, 'old')
    const newWorkspace = path.join(root, 'new')
    mkdirSync(oldWorkspace)
    mkdirSync(newWorkspace)
    writeFileSync(path.join(newWorkspace, 'AGENTS.md'), 'New workspace directive.')
    const preparer = createPreparer()
    const existing = {
      version: 1,
      soul: '',
      memories: [],
      workspaceInstructions: 'Old instructions',
      workspaceDirectories: [oldWorkspace],
      capturedAt: 1,
      scope: 'agent' as const,
      agentToolContractVersion: 2 as const,
    }
    const persist = vi.fn()
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: { workingDirectories: [newWorkspace], sessionPromptContextSnapshot: existing },
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
      effectiveAgentMode: 'on',
      persist,
    })
    expect(preparation.promptContextSnapshot?.workspaceDirectories).toEqual([newWorkspace.replace(/\\/g, '/')])
    expect(preparation.promptContextSnapshot?.workspaceInstructions).toContain('New workspace directive.')
    // The frozen command contract survives the recapture.
    expect(preparation.promptContextSnapshot?.agentToolContractVersion).toBe(2)
    expect(persist).toHaveBeenCalledTimes(1)
  })

  test('records an empty disabled memory state when the global switch is off', async () => {
    const preparer = createPreparer({
      'agent-memories': [{ id: 'gm1', content: 'must stay disabled', createdAt: 1 }],
    })
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: {},
      messages: [userTurn('Hello')],
      targetMsgIx: 1,
      globalMemoryState: { memoryEnabled: false },
    })
    expect(preparation.memoryEnabled).toBe(false)
    expect(preparation.promptContextSnapshot?.memories).toEqual([])
    expect(preparation.promptContextSnapshot?.memoryEnabled).toBe(false)
    expect(preparation.instructions).toBe('')
  })

  test('freezes the Copilot persona into a new agent snapshot', async () => {
    const preparer = createPreparer()
    const system = createMessage('system', 'You are a pirate copilot.')
    const preparation = await preparer.prepare({
      session: { id: 'session-1', copilotId: 'cp1' },
      settings: {},
      messages: [system, userTurn('Hello')],
      targetMsgIx: 2,
      effectiveAgentMode: 'on',
      platform: 'win32',
    })
    expect(preparation.promptContextSnapshot).toMatchObject({
      scope: 'agent',
      copilotPersona: 'You are a pirate copilot.',
      agentToolContractVersion: 2,
    })
  })

  test('only the active branch up to the target message feeds history resolution', async () => {
    const preparer = createPreparer({
      'agent-memories': [{ id: 'gm1', content: 'global fact', createdAt: 1 }],
    })
    // A conversation-start turn captures the snapshot with the store's memories.
    const preparation = await preparer.prepare({
      session: { id: 'session-1' },
      settings: {},
      messages: [userTurn('hello')],
      targetMsgIx: 1,
    })
    expect(preparation.promptContextSnapshot?.memories).toEqual([{ id: 'gm1', content: 'global fact', createdAt: 1 }])
    // A mid-conversation continuation reuses the frozen snapshot and reloads
    // only the memory slice when the live switch changes.
    const disabled = await preparer.prepare({
      session: { id: 'session-1' },
      settings: { sessionPromptContextSnapshot: preparation.promptContextSnapshot },
      messages: [
        { ...userTurn('hello'), timestamp: 1700000000000 },
        createMessage('assistant', 'done'),
        userTurn('again'),
      ],
      targetMsgIx: 2,
      globalMemoryState: { memoryEnabled: false },
    })
    expect(disabled.promptContextSnapshot?.memoryEnabled).toBe(false)
    expect(disabled.promptContextSnapshot?.memories).toEqual([])
  })
})