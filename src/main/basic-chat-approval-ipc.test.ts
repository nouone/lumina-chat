// Slice 7f pass 4: desktop IPC handlers that read and answer persisted approval requests.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import { BASIC_CHAT_RUNS, basicChatApprovalMirror } from '@shared/basic-chat-runs'
import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import { createMessage, type Message } from '@shared/types'
import { IDBFactory } from 'fake-indexeddb'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { approvalArgumentsDigest, approvalPolicyContext, canonicalWorkingDirectory } from './basic-chat-approval'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  executeTool: vi.fn(),
}))
const selection = { provider: 'test-provider', modelId: 'test-model' }
const workspace = path.join(tmpdir(), 'lumina-approval-ipc-workspace')
const deniedCommand = 'Set-Content -Path note.txt -Value test'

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
  desktopSettings: {
    readForOperation: () => ({ settings: { runBudgets: { approvalMinutes: 60 } } }),
  },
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

function createStore() {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  return { store, rows }
}

async function seedApproval(
  store: BasicChatSessionRows,
  sessionId: string,
  run: { id: string; reply: { id: string } },
  overrides: {
    toolCallId?: string
    command?: string
    status?: BasicChatApprovalRequest['status']
    expiresAt?: number
    policyMode?: 'smart' | 'full_access' | 'always_ask'
    stepIndex?: number
  } = {}
) {
  const toolCallId = overrides.toolCallId ?? 'tc-1'
  const command = overrides.command ?? deniedCommand
  const args = { command }
  const workingDirectory = canonicalWorkingDirectory(workspace)
  const policy = approvalPolicyContext(
    { commandApprovalMode: overrides.policyMode ?? 'smart', workingDirectories: [workspace] },
    defaultSafety(),
    false
  )
  const now = Date.now()
  const request: BasicChatApprovalRequest = {
    requestId: randomUUID(),
    sessionId,
    runId: run.id,
    replyMessageId: run.reply.id,
    toolCallId,
    toolName: 'run_command',
    workingDirectory,
    argumentsDigest: approvalArgumentsDigest(args),
    uiPayload: { type: 'user_exec_approval', command, workdir: workingDirectory },
    policy,
    status: overrides.status ?? 'pending',
    createdAt: now,
    expiresAt: overrides.expiresAt ?? now + 600_000,
  }
  const created = await store.createApprovalRequest!(sessionId, request)
  if (!created) throw new Error('Could not seed the approval request')
  await store.updateMessage!(sessionId, run.reply.id, (current) => {
    const base = current ?? createMessage('assistant')
    return {
      ...base,
      contentParts: [
        ...(base.contentParts ?? []).filter(
          (part) => !(part.type === 'tool-call' && part.toolCallId === toolCallId)
        ),
        {
          type: 'tool-call',
          toolCallId,
          toolName: 'run_command',
          args,
          state: 'paused',
          pauseReason: request.uiPayload,
          stepIndex: overrides.stepIndex ?? 0,
        },
      ] as Message['contentParts'],
    }
  })
  return request
}

async function seedSession(store: BasicChatSessionRows, owner: Owner) {
  const invoke = (channel: string, payload: unknown) =>
    fixture.handlers.get(channel)!({ sender: owner, senderFrame: owner.mainFrame }, structuredClone(payload))
  const session = (await invoke(BASIC_CHAT_RUNS.create, selection)) as { id: string }
  await store.updateSessionSettings(
    session.id,
    { commandApprovalMode: 'smart', workingDirectories: [workspace] },
    null
  )
  const read = await store.read(session.id)
  if (!read) throw new Error('Missing session')
  const run = {
    id: randomUUID(),
    commandId: randomUUID(),
    status: 'running' as const,
    user: createMessage('user', 'run the command'),
    reply: { ...createMessage('assistant'), generating: true, model: 'test-model' },
  }
  await store.admit(session.id, run, read.revision)
  return { session, run, invoke }
}

describe('desktop IPC for persisted approval requests', () => {
  beforeEach(() => {
    fixture.handlers.clear()
    fixture.executeTool.mockReset()
    vi.resetModules()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  async function setup() {
    vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '1')
    const { store, rows } = createStore()
    const owner = createOwner()
    const { registerBasicChatRunHandlers } = await import('./basic-chat-run-ipc')
    registerBasicChatRunHandlers(() => owner as unknown as WebContents, async () => store)
    // Let the eager service open settle before the first call.
    await Promise.resolve()
    return { store, rows, owner, registerBasicChatRunHandlers }
  }

  it('authorizes only the main application frame for both operations', async () => {
    const { store, rows, owner, registerBasicChatRunHandlers } = await setup()
    const { session, run } = await seedSession(store, owner)
    const request = await seedApproval(store, session.id, run)
    const readHandler = fixture.handlers.get(BASIC_CHAT_RUNS.readApprovals)!
    const answerHandler = fixture.handlers.get(BASIC_CHAT_RUNS.answerApproval)!
    const intruder = createOwner()
    await expect(
      Promise.resolve().then(() => readHandler({ sender: intruder, senderFrame: intruder.mainFrame }, session.id))
    ).rejects.toThrow('main application window')
    await expect(
      Promise.resolve().then(() => readHandler({ sender: owner, senderFrame: {} }, session.id))
    ).rejects.toThrow('main application window')
    await expect(
      Promise.resolve().then(() =>
        answerHandler(
          { sender: owner, senderFrame: {} },
          { sessionId: session.id, requestId: request.requestId, decision: 'deny' }
        )
      )
    ).rejects.toThrow('main application window')
    // No owner window means no authorized sender either.
    registerBasicChatRunHandlers(() => undefined, async () => store)
    // (the rebuilt handler set replaces the earlier one in the mock registry)
    const readWithoutOwner = fixture.handlers.get(BASIC_CHAT_RUNS.readApprovals)!
    await expect(
      Promise.resolve().then(() => readWithoutOwner({ sender: owner, senderFrame: owner.mainFrame }, session.id))
    ).rejects.toThrow('main application window')
    rows.close()
  })

  it('reads persisted requests for a session and reports expiry on read', async () => {
    const { store, rows, owner } = await setup()
    const { session, run, invoke } = await seedSession(store, owner)
    const pending = await seedApproval(store, session.id, run, { toolCallId: 'tc-live' })
    const overdue = await seedApproval(store, session.id, run, {
      toolCallId: 'tc-old',
      command: 'Remove-Item -Recurse .',
      stepIndex: 1,
      expiresAt: Date.now() - 1_000,
    })
    const list = (await invoke(BASIC_CHAT_RUNS.readApprovals, session.id)) as BasicChatApprovalRequest[]
    expect(list).toHaveLength(2)
    expect(list.find((item) => item.requestId === pending.requestId)).toMatchObject({
      status: 'pending',
      toolCallId: 'tc-live',
    })
    expect(list.find((item) => item.requestId === overdue.requestId)).toMatchObject({
      status: 'expired',
      resolutionReason: 'expired',
    })
    expect(owner.send).toHaveBeenCalledWith(
      basicChatApprovalMirror,
      expect.objectContaining({
        sessionId: session.id,
        request: expect.objectContaining({ requestId: overdue.requestId, status: 'expired' }),
      })
    )
    rows.close()
  })

  it('returns conflict for a second answer and never executes the tool', async () => {
    const { store, rows, owner } = await setup()
    const { session, run, invoke } = await seedSession(store, owner)
    const request = await seedApproval(store, session.id, run)
    const first = await invoke(BASIC_CHAT_RUNS.answerApproval, {
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'deny',
    })
    expect(first).toMatchObject({ status: 'denied', request: { status: 'denied', answeredBy: 'desktop-main-window' } })
    const second = await invoke(BASIC_CHAT_RUNS.answerApproval, {
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
    })
    expect(second).toMatchObject({ status: 'conflict', request: { status: 'denied' } })
    expect(fixture.executeTool).not.toHaveBeenCalled()
    rows.close()
  })

  it('returns expired when answering an overdue request', async () => {
    const { store, rows, owner } = await setup()
    const { session, run, invoke } = await seedSession(store, owner)
    const request = await seedApproval(store, session.id, run, { expiresAt: Date.now() - 1_000 })
    const answer = await invoke(BASIC_CHAT_RUNS.answerApproval, {
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
    })
    expect(answer).toMatchObject({ status: 'expired', request: { status: 'expired' } })
    expect(fixture.executeTool).not.toHaveBeenCalled()
    rows.close()
  })

  it('returns invalidated as a denied outcome with the reason and does not execute', async () => {
    const { store, rows, owner } = await setup()
    const { session, run, invoke } = await seedSession(store, owner)
    const request = await seedApproval(store, session.id, run)
    await store.updateSessionSettings(session.id, { commandApprovalMode: 'full_access' }, null)
    const answer = (await invoke(BASIC_CHAT_RUNS.answerApproval, {
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
    })) as { status: string; reason?: string; request: BasicChatApprovalRequest }
    expect(answer.status).toBe('denied')
    expect(answer.reason).toContain('the approval mode changed')
    expect(answer.request).toMatchObject({
      status: 'denied',
      resolutionReason: expect.stringContaining('the approval mode changed'),
    })
    expect(fixture.executeTool).not.toHaveBeenCalled()
    rows.close()
  })

  it('keeps the pending request readable and answerable after the window is reopened', async () => {
    vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '1')
    const { store, rows } = createStore()
    const firstOwner = createOwner()
    let owner = firstOwner
    const { registerBasicChatRunHandlers } = await import('./basic-chat-run-ipc')
    registerBasicChatRunHandlers(() => owner as unknown as WebContents, async () => store)
    await Promise.resolve()
    const { session, run, invoke } = await seedSession(store, firstOwner)
    const request = await seedApproval(store, session.id, run)
    const before = (await invoke(BASIC_CHAT_RUNS.readApprovals, session.id)) as BasicChatApprovalRequest[]
    expect(before).toMatchObject([{ requestId: request.requestId, status: 'pending' }])
    // A reopened window is a new main frame; the durable request is still there.
    const reopened = createOwner()
    owner = reopened
    const invokeReopened = (channel: string, payload: unknown) =>
      fixture.handlers.get(channel)!({ sender: reopened, senderFrame: reopened.mainFrame }, structuredClone(payload))
    const after = (await invokeReopened(BASIC_CHAT_RUNS.readApprovals, session.id)) as BasicChatApprovalRequest[]
    expect(after).toMatchObject([{ requestId: request.requestId, status: 'pending' }])
    const answer = (await invokeReopened(BASIC_CHAT_RUNS.answerApproval, {
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'deny',
    })) as { status: string }
    expect(answer.status).toBe('denied')
    expect(reopened.send).toHaveBeenCalledWith(
      basicChatApprovalMirror,
      expect.objectContaining({
        sessionId: session.id,
        request: expect.objectContaining({ requestId: request.requestId, status: 'denied' }),
      })
    )
    rows.close()
  })

  it('rejects renderer-supplied approval data beside the identity and decision', async () => {
    const { store, rows, owner } = await setup()
    const { session, run, invoke } = await seedSession(store, owner)
    const request = await seedApproval(store, session.id, run)
    for (const extra of [
      { approved: true },
      { command: 'echo hi' },
      { workingDirectory: '/tmp' },
      { approvalMode: 'full_access' },
      { clientId: 'spoofed' },
    ]) {
      await expect(
        invoke(BASIC_CHAT_RUNS.answerApproval, {
          sessionId: session.id,
          requestId: request.requestId,
          decision: 'approve',
          ...extra,
        })
      ).rejects.toThrow()
    }
    const stored = (await store.readApprovalRequests!(session.id))[0]
    expect(stored?.status).toBe('pending')
    expect(fixture.executeTool).not.toHaveBeenCalled()
    rows.close()
  })
})
