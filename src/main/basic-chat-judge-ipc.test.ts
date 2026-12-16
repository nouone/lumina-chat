// Slice 7h pass 4: Judge review IPC authorization and strict payload validation.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import { IDBFactory } from 'fake-indexeddb'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  executeTool: vi.fn(),
}))

function defaultSafety(): SafetyLists {
  return {
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    protectedFolders: [],
    alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS],
  }
}

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) =>
      fixture.handlers.set(channel, handler),
  },
  app: { whenReady: () => Promise.resolve() },
}))
vi.mock('./adapters', () => ({ createModel: vi.fn() }))
vi.mock('./store-node', () => ({
  desktopSettings: { readForOperation: () => ({ settings: { runBudgets: { approvalMinutes: 60 } } }) },
  store: { get: () => undefined, set: () => {} },
}))
vi.mock('./util', () => ({ getLogger: () => ({ error: vi.fn(), warn: vi.fn() }) }))
vi.mock('./basic-chat-session-storage', () => ({ openBasicChatStorage: vi.fn() }))
vi.mock('./basic-chat-prompt-preparation', () => ({
  BasicChatPromptPreparer: class {},
  createBasicChatPromptHostRepository: () => ({}),
}))
vi.mock('./safety-list-settings', () => ({ effectiveSafetyLists: () => defaultSafety() }))
vi.mock('./workspace-instructions', () => ({ loadWorkspaceInstructions: vi.fn(async () => undefined) }))
vi.mock('./main-host-tool-executor', () => ({
  executeMainHostTool: fixture.executeTool,
  mainHostCheckFileVersion: vi.fn(async () => true),
  mainHostFileMutationAdmission: vi.fn(),
  mainHostResolveCommandRetry: vi.fn(),
}))

type Owner = EventEmitter & { mainFrame: object; send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean }

function createOwner(): Owner {
  return Object.assign(new EventEmitter(), {
    mainFrame: {},
    send: vi.fn(),
    isDestroyed: () => false,
  }) as unknown as Owner
}

async function setup() {
  vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '1')
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  const owner = createOwner()
  const { registerBasicChatRunHandlers } = await import('./basic-chat-run-ipc')
  registerBasicChatRunHandlers(() => owner as unknown as WebContents, async () => store)
  await Promise.resolve()
  const invoke = (channel: string, payload: unknown) =>
    fixture.handlers.get(channel)!({ sender: owner, senderFrame: owner.mainFrame }, structuredClone(payload))
  const session = (await invoke(BASIC_CHAT_RUNS.create, { provider: 'p', modelId: 'm' })) as { id: string }
  await store.updateSessionSettings(
    session.id,
    { provider: 'p', modelId: 'm', workingDirectories: [tmpdir()] },
    null
  )
  return { store, rows, owner, invoke, sessionId: session.id }
}

describe('desktop IPC for Judge reviews', () => {
  beforeEach(() => {
    fixture.handlers.clear()
    vi.resetModules()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('authorizes only the main frame for judge operations', async () => {
    const { rows, sessionId, invoke } = await setup()
    const intruder = createOwner()
    for (const channel of [BASIC_CHAT_RUNS.judgeRead, BASIC_CHAT_RUNS.judgeStart, BASIC_CHAT_RUNS.judgeAnswer]) {
      const handler = fixture.handlers.get(channel)!
      await expect(
        Promise.resolve().then(() => handler({ sender: intruder, senderFrame: intruder.mainFrame }, sessionId))
      ).rejects.toThrow('main application window')
    }
    expect(await invoke(BASIC_CHAT_RUNS.judgeRead, sessionId)).toEqual([])
    rows.close()
  })

  it('rejects renderer-supplied policy, mode and directory fields', async () => {
    const { rows, sessionId, invoke } = await setup()
    for (const extra of [
      { approved: true },
      { workingDirectories: ['/tmp'] },
      { approvalMode: 'full_access' },
      { policy: {} },
    ]) {
      await expect(
        invoke(BASIC_CHAT_RUNS.judgeStart, {
          sessionId,
          replyMessageId: randomUUID(),
          ...extra,
        })
      ).rejects.toThrow()
    }
    for (const extra of [{ approved: true }, { mode: 'autonomous' }, { roots: ['/'] }, { clientId: 'spoofed' }]) {
      await expect(
        invoke(BASIC_CHAT_RUNS.judgeAnswer, {
          sessionId,
          reviewId: randomUUID(),
          action: 'cancel',
          ...extra,
        })
      ).rejects.toThrow()
    }
    rows.close()
  })

  it('answers an unknown review as not-found and never touches approvals', async () => {
    const { rows, store, sessionId, invoke } = await setup()
    const answer = (await invoke(BASIC_CHAT_RUNS.judgeAnswer, {
      sessionId,
      reviewId: randomUUID(),
      action: 'approve',
    })) as { status: string }
    expect(answer.status).toBe('not-found')
    expect(await store.readApprovalRequests!(sessionId)).toEqual([])
    rows.close()
  })
})
