// Slice 7f pass 2: persisted approval requests in the main service. A fake tool
// stands behind the service interface; no real work-mode execution yet.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import type { BasicChatStorage } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS, UNCLASSIFIED_REMOTE_TOOL_DENY_REASON } from '@shared/tool-policy'
import { createMessage, type Message, type Settings } from '@shared/types'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { approvalArgumentsDigest, canonicalWorkingDirectory, type BasicChatMcpHost } from './basic-chat-approval'
import { BasicChatRunService } from './basic-chat-run-service'
import { executeMainHostTool } from './main-host-tool-executor'
import { McpService } from './mcp/mcp-service'
import { evaluateMainHostToolAdmission } from './tool-policy'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const workspace = path.join(tmpdir(), 'lumina-approval-workspace')
const otherDirectory = path.join(tmpdir(), 'lumina-approval-other')
const deniedCommand = 'Set-Content -Path note.txt -Value test'

afterEach(() => {
  for (const close of closeConnections.splice(0)) close()
  vi.unstubAllGlobals()
})

function defaultSafety(): SafetyLists {
  return {
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    protectedFolders: [],
    alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS],
  }
}

function createHarness() {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  return { store }
}

function createService(
  store: BasicChatStorage,
  options: {
    clock?: () => number
    safety?: () => SafetyLists
    executeTool?: (input: {
      sessionId: string
      runId: string
      replyMessageId: string
      toolCallId: string
      toolName: string
      args: Record<string, unknown>
      workingDirectory: string
    }) => Promise<unknown>
    resolveProvider?: () => Promise<unknown>
    chatStream?: (prompt: unknown[]) => AsyncGenerator<unknown>
    checkFileVersion?: (input: {
      sessionId: string
      filePath: string
      workingDirectory: string
      version: string
    }) => Promise<boolean> | boolean
    resolveCommandRetry?: (input: {
      sessionId: string
      command: string
      cwd: string
      shell: 'bash' | 'powershell'
    }) => { valid: true; retryOf: string } | { valid: false; error: string }
    fileMutationAdmission?: (input: unknown) => Promise<unknown> | unknown
    mcp?: BasicChatMcpHost
  } = {}
) {
  const globalSettings = { runBudgets: { approvalMinutes: 1 } } as unknown as Settings
  const provider = options.resolveProvider ?? vi.fn(async () => undefined)
  const chatStream = options.chatStream ?? (async function* () {})
  return new BasicChatRunService(
    store,
    new InferenceScheduler(),
    async () => {
      await provider()
      return {
        model: {
          chatStream: (prompt: unknown[]) => chatStream(prompt),
          paint: async () => [],
        } as unknown as import('@shared/models/types').ModelInterface,
        concurrency: 1,
      }
    },
    vi.fn(),
    undefined,
    undefined,
    () => globalSettings,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readSafetyLists: options.safety ?? defaultSafety,
      ...(options.clock ? { now: options.clock } : {}),
      ...(options.executeTool ? { executeTool: options.executeTool } : {}),
      ...(options.checkFileVersion ? { checkFileVersion: options.checkFileVersion } : {}),
      ...(options.resolveCommandRetry ? { resolveCommandRetry: options.resolveCommandRetry } : {}),
      ...(options.fileMutationAdmission
        ? { fileMutationAdmission: options.fileMutationAdmission as never }
        : {}),
      ...(options.mcp ? { mcp: options.mcp } : {}),
    }
  )
}

async function seedRunningRun(store: BasicChatStorage, sessionId: string) {
  const read = await store.read(sessionId)
  if (!read) throw new Error('Missing session')
  const run = {
    id: randomUUID(),
    commandId: randomUUID(),
    status: 'running' as const,
    user: createMessage('user', 'run the command'),
    reply: { ...createMessage('assistant'), generating: true, model: 'test-model' },
  }
  await store.admit(sessionId, run, read.revision)
  return run
}

async function pauseRequest(
  service: BasicChatRunService,
  store: BasicChatStorage,
  sessionId: string,
  run: { id: string; reply: { id: string } },
  overrides: { toolCallId?: string; command?: string; workingDirectory?: string; unattended?: boolean; tainted?: boolean } = {}
) {
  const toolCallId = overrides.toolCallId ?? 'tool-1'
  const args = { command: overrides.command ?? deniedCommand }
  const result = await service.requestToolCall({
    sessionId,
    runId: run.id,
    replyMessageId: run.reply.id,
    toolCallId,
    toolName: 'run_command',
    args,
    workingDirectory: overrides.workingDirectory ?? workspace,
    ...(overrides.unattended ? { unattended: true } : {}),
    ...(overrides.tainted ? { tainted: true } : {}),
  })
  return { result, toolCallId, args }
}

function replyPart(message: Message, toolCallId: string) {
  const part = message.contentParts.find(
    (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === toolCallId
  )
  if (!part || part.type !== 'tool-call') throw new Error('Missing tool-call part')
  return part
}

function proxyStore(
  store: BasicChatStorage,
  hooks: {
    updateApprovalRequest?: (
      args: Parameters<NonNullable<BasicChatStorage['updateApprovalRequest']>>,
      base: NonNullable<BasicChatStorage['updateApprovalRequest']>
    ) => Promise<Awaited<ReturnType<NonNullable<BasicChatStorage['updateApprovalRequest']>>>>
    updateMessage?: (
      args: Parameters<NonNullable<BasicChatStorage['updateMessage']>>,
      base: NonNullable<BasicChatStorage['updateMessage']>
    ) => Promise<void>
  }
): BasicChatStorage {
  return new Proxy(store as BasicChatSessionRows, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property === 'updateApprovalRequest' && hooks.updateApprovalRequest) {
        return (...args: Parameters<NonNullable<BasicChatStorage['updateApprovalRequest']>>) =>
          hooks.updateApprovalRequest!(args, target.updateApprovalRequest!.bind(target))
      }
      if (property === 'updateMessage' && hooks.updateMessage) {
        return (...args: Parameters<NonNullable<BasicChatStorage['updateMessage']>>) =>
          hooks.updateMessage!(args, target.updateMessage!.bind(target))
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

describe('main-host persisted approval requests', () => {
  it('pauses without a callback: pending request, paused projection and waiting state', async () => {
    let clock = 1_000_000
    const safety = defaultSafety()
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, safety: () => safety, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId, args } = await pauseRequest(service, store, session.id, run)
    expect(result.status).toBe('pending')
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(result.request).toMatchObject({
      sessionId: session.id,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId,
      toolName: 'run_command',
      workingDirectory: canonicalWorkingDirectory(workspace),
      argumentsDigest: approvalArgumentsDigest(args),
      status: 'pending',
      createdAt: clock,
      expiresAt: clock + 60_000,
      uiPayload: { type: 'user_exec_approval', command: deniedCommand, workdir: canonicalWorkingDirectory(workspace) },
      policy: {
        approvalMode: 'smart',
        workingDirectories: [canonicalWorkingDirectory(workspace)],
        safety: {
          blockedSites: [...safety.blockedSites].sort(),
          protectedFolders: [],
          alwaysAskCommands: [...safety.alwaysAskCommands].sort(),
        },
      },
    })
    expect(result.request.uiPayload).not.toHaveProperty('explanation')
    expect(executeTool).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    const part = replyPart(reply, toolCallId)
    expect(part).toMatchObject({ state: 'paused', pauseReason: result.request.uiPayload })
    expect(reply.generating).toBe(false)
    expect(reply.finishReason).toBe('tool-call-paused')
    expect(reply.basicChatRun?.status).toBe('waiting')
    expect(await service.readApprovals({ sessionId: session.id })).toHaveLength(1)
  })

  it('approves once: executes the fake tool, records intent and completion, second answer conflicts', async () => {
    let clock = 1_000_000
    const safety = defaultSafety()
    const executed: unknown[] = []
    const executeTool = vi.fn(async (input: { toolCallId: string; workingDirectory: string }) => {
      executed.push(input)
      return { ok: true, toolCallId: input.toolCallId }
    })
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, safety: () => safety, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const requestId = result.request.requestId
    clock += 1_000
    const answer = await service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-a' })
    expect(answer.status).toBe('approved')
    if (answer.status !== 'approved') throw new Error('Expected approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executed[0]).toMatchObject({
      sessionId: session.id,
      runId: run.id,
      toolCallId,
      workingDirectory: canonicalWorkingDirectory(workspace),
    })
    expect(answer.request).toMatchObject({
      status: 'approved',
      answeredBy: 'client-a',
      resolvedAt: clock,
      execution: { intentAt: clock, completedAt: clock, outcome: 'completed' },
    })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    const part = replyPart(reply, toolCallId)
    expect(part).toMatchObject({ state: 'result', result: { ok: true, toolCallId }, pauseReason: undefined })
    expect(reply.basicChatRun?.status).not.toBe('waiting')
    const second = await service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-b' })
    expect(second).toMatchObject({ status: 'conflict', request: { status: 'approved', answeredBy: 'client-a' } })
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('denies without executing and records the answering client', async () => {
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'deny',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      request: { status: 'denied', answeredBy: 'client-a' },
    })
    expect(executeTool).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { success: false, stderr: 'Command denied by user.' },
    })
  })

  it('lets the first concurrent answer win and returns a conflict without a second execution', async () => {
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const requestId = result.request.requestId
    const [approve, deny] = await Promise.all([
      service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-a' }),
      service.answerApproval({ sessionId: session.id, requestId, decision: 'deny', clientId: 'client-b' }),
    ])
    expect(approve.status).toBe('approved')
    expect(deny.status).toBe('conflict')
    expect(executeTool).toHaveBeenCalledOnce()
    const stored = (await store.readApprovalRequests(session.id))[0]
    expect(stored).toMatchObject({ status: 'approved', answeredBy: 'client-a' })
  })

  it('keeps an unexpired request resumable across a restart and executes it once on answer', async () => {
    let clock = 1_000_000
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const first = createService(store, { clock: () => clock, executeTool })
    const session = await first.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(first, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const requestId = result.request.requestId
    const restarted = createService(store, { clock: () => clock, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    const approvals = await restarted.readApprovals({ sessionId: session.id })
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ requestId, status: 'pending' })
    expect(executeTool).not.toHaveBeenCalled()
    const answer = await restarted.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-a' })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('expires an overdue request on restart without executing the tool or calling the provider', async () => {
    let clock = 1_000_000
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const first = createService(store, { clock: () => clock, executeTool })
    const session = await first.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(first, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    clock += 60_001
    const resolveProvider = vi.fn(async () => undefined)
    const restarted = createService(store, { clock: () => clock, executeTool, resolveProvider })
    await store.recover()
    await restarted.recoverQueuedWork()
    const approvals = await restarted.readApprovals({ sessionId: session.id })
    expect(approvals[0]).toMatchObject({ status: 'expired', resolvedAt: clock, resolutionReason: 'expired' })
    expect(approvals[0]?.answeredBy).toBeUndefined()
    expect(executeTool).not.toHaveBeenCalled()
    expect(resolveProvider).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { success: false, stderr: expect.stringContaining('expired') },
    })
  })

  it('evaluates expiry on answer', async () => {
    let clock = 1_000_000
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    clock = result.request.expiresAt + 1
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({ status: 'expired', request: { status: 'expired', resolvedAt: clock } })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('evaluates expiry on read', async () => {
    let clock = 1_000_000
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    clock = result.request.expiresAt + 1
    const approvals = await service.readApprovals({ sessionId: session.id })
    expect(approvals[0]).toMatchObject({ status: 'expired', resolvedAt: clock })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it.each([
    ['approval mode', async (store: BasicChatStorage, sessionId: string) => {
      await store.updateSessionSettings!(sessionId, { commandApprovalMode: 'full_access' }, null)
    }, 'approval mode'],
    ['working directory', async (store: BasicChatStorage, sessionId: string) => {
      await store.updateSessionSettings!(sessionId, { workingDirectories: [otherDirectory] }, null)
    }, 'working directories'],
    ['safety list', async (store: BasicChatStorage, _sessionId: string, bump: () => void) => {
      void store
      bump()
    }, 'safety lists'],
  ] as const)('invalidates the request when the bound %s changes', async (_name, drift, reasonText) => {
    let safety = defaultSafety()
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { safety: () => safety, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    await drift(store, session.id, () => {
      safety = { ...safety, blockedSites: [...safety.blockedSites, 'blocked.example'] }
    })
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('denied')
    if (answer.status !== 'denied') throw new Error('Expected denied')
    expect(answer.reason).toContain(reasonText)
    expect(answer.request).toMatchObject({ status: 'denied', answeredBy: 'client-a', resolutionReason: expect.stringContaining(reasonText) })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('invalidates the request when the reviewed arguments changed', async () => {
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    await store.updateMessage!(session.id, run.reply.id, (current) => {
      if (!current) throw new Error('Missing reply')
      return {
        ...current,
        contentParts: current.contentParts.map((part) =>
          part.type === 'tool-call' && part.toolCallId === toolCallId
            ? { ...part, args: { command: 'Remove-Item -Recurse -Force .' } }
            : part
        ),
      }
    })
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('arguments changed'),
      request: { status: 'denied' },
    })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('invalidates a request created while tainted when the re-check denies it', async () => {
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(result.request.policy.tainted).toBe(false)
    // The request's bound policy context records the taint state it was created
    // with; answering re-checks policy with that saved value, not a clean run.
    await store.updateApprovalRequest!(session.id, result.request.requestId, (current) => ({
      ...current,
      policy: { ...current.policy, tainted: true },
    }))
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('untrusted content'),
      request: { status: 'denied', resolutionReason: expect.stringContaining('untrusted content') },
    })
    expect(executeTool).not.toHaveBeenCalled()
    // The denial reason must reach the tool-part UI, which reads `error`, not only `stderr`.
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, result.request.toolCallId)).toMatchObject({
      state: 'error',
      result: {
        success: false,
        error: expect.stringContaining('untrusted content'),
        stderr: expect.stringContaining('untrusted content'),
      },
    })
  })

  it('denies unverifiable tools for unattended runs without creating a request', async () => {
    const executeTool = vi.fn(async () => ({ ok: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run, {
      command: 'Remove-Item file.txt',
      unattended: true,
    })
    expect(result).toMatchObject({
      status: 'denied',
      reason: 'Unverifiable tools are unavailable to unattended runs.',
    })
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { success: false, stderr: expect.stringContaining('unavailable to unattended runs') },
    })
  })

  it('never re-runs a call crashed at intent, records outcome unknown', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { ok: true }
    })
    let clock = 1_000_000
    const safety = defaultSafety()
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let calls = 0
    const crashing = proxyStore(store, {
      updateApprovalRequest: async (args, base) => {
        calls += 1
        const outcome = await base(...args)
        if (calls === 2 && outcome.applied) throw new Error('simulated crash after intent')
        return outcome
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, safety: () => safety, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash after intent')
    expect(executed).toEqual([])
    const restarted = createService(store, { clock: () => clock, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual([])
    const stored = (await store.readApprovalRequests!(session.id))[0]
    expect(stored?.execution).toMatchObject({ outcome: 'unknown' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { error: expect.stringContaining('Outcome unknown') },
    })
  })

  it('never re-runs a call crashed after its effect, records outcome unknown', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { ok: true }
    })
    let clock = 1_000_000
    const safety = defaultSafety()
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let cut = false
    const crashing = proxyStore(store, {
      updateMessage: async (_args, _base) => {
        if (!cut) {
          cut = true
          throw new Error('simulated crash before result persisted')
        }
        return _base(..._args)
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, safety: () => safety, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash before result persisted')
    expect(executed).toEqual(['run'])
    const restarted = createService(store, { clock: () => clock, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual(['run'])
    const stored = (await store.readApprovalRequests!(session.id))[0]
    expect(stored?.execution).toMatchObject({ outcome: 'unknown' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { error: expect.stringContaining('Outcome unknown') },
    })
  })

  it('does not re-run a call crashed after its result landed; recovery completes it', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { ok: true }
    })
    let clock = 1_000_000
    const safety = defaultSafety()
    const { store } = await createHarness()
    const service = createService(store, { clock: () => clock, executeTool })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseRequest(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let calls = 0
    const crashing = proxyStore(store, {
      updateApprovalRequest: async (args, base) => {
        calls += 1
        if (calls === 3) throw new Error('simulated crash before completion')
        return base(...args)
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, safety: () => safety, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash before completion')
    expect(executed).toEqual(['run'])
    const restarted = createService(store, { clock: () => clock, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual(['run'])
    const stored = (await store.readApprovalRequests!(session.id))[0]
    expect(stored?.execution).toMatchObject({ outcome: 'completed' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'result', result: { ok: true } })
  })
})

describe('main-host approval bindings and resume (pass 3)', () => {
  const filePayload = {
    type: 'file_mutation_approval',
    title: 'Edit file: note.txt',
    preview: '',
    stats: { mode: 'edit', edits: 1, addedLines: 1, removedLines: 1 },
    editPreview: { version: 'v1' },
  }
  const fileAdmission = () => ({ status: 'approval-required', payload: filePayload })
  const fileArgs = { file_path: 'note.txt', edits: [{ old_text: 'a', new_text: 'b' }] }

  async function pauseFileEdit(service: BasicChatRunService, store: BasicChatStorage, sessionId: string) {
    const run = await seedRunningRun(store, sessionId)
    const result = await service.requestToolCall({
      sessionId,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId: 'file-1',
      toolName: 'edit_file',
      args: fileArgs,
      workingDirectory: workspace,
    })
    if (result.status !== 'pending') throw new Error('Expected pending')
    return result.request
  }

  it('denies an edit approval when the previewed file version drifted', async () => {
    const executeTool = vi.fn(async () => ({ success: true, file_path: 'note.txt' }))
    const checkFileVersion = vi.fn(() => false)
    const { store } = await createHarness()
    const service = createService(store, { executeTool, checkFileVersion, fileMutationAdmission: fileAdmission })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const request = await pauseFileEdit(service, store, session.id)
    expect(request.uiPayload).toEqual(filePayload)
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('denied')
    if (answer.status !== 'denied') throw new Error('Expected denied')
    expect(answer.reason).toContain('file changed')
    expect(checkFileVersion).toHaveBeenCalledWith({
      sessionId: session.id,
      filePath: 'note.txt',
      workingDirectory: canonicalWorkingDirectory(workspace),
      version: 'v1',
    })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('executes an edit approval once when the previewed file version still matches', async () => {
    const executeTool = vi.fn(async () => ({ success: true, file_path: 'note.txt' }))
    const checkFileVersion = vi.fn(() => true)
    const { store } = await createHarness()
    const service = createService(store, { executeTool, checkFileVersion, fileMutationAdmission: fileAdmission })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const request = await pauseFileEdit(service, store, session.id)
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'edit_file', args: fileArgs, uiPayload: filePayload })
    )
  })

  it('carries the sandbox-retry reference and justification for an escalated host retry', async () => {
    const resolveCommandRetry = vi.fn(() => ({ valid: true as const, retryOf: 'sandbox-retry-1' }))
    const executeTool = vi.fn(async () => ({ success: true }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool, resolveCommandRetry })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const result = await service.requestToolCall({
      sessionId: session.id,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId: 'tool-1',
      toolName: 'run_command',
      args: {
        command: deniedCommand,
        sandbox_permissions: 'danger-full-access',
        justification: 'Needs the host toolchain.',
      },
      workingDirectory: workspace,
    })
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(resolveCommandRetry).toHaveBeenCalledWith({
      sessionId: session.id,
      command: deniedCommand,
      cwd: canonicalWorkingDirectory(workspace),
      shell: process.platform === 'win32' ? 'powershell' : 'bash',
    })
    expect(result.request.uiPayload).toEqual({
      type: 'command_escalation_approval',
      command: deniedCommand,
      retryOf: 'sandbox-retry-1',
      justification: 'Needs the host toolchain.',
      workdir: canonicalWorkingDirectory(workspace),
    })
  })

  it('falls back to the plain command approval when no failed sandbox retry matches', async () => {
    const resolveCommandRetry = vi.fn(() => ({ valid: false as const, error: 'No matching sandbox failure.' }))
    const { store } = await createHarness()
    const service = createService(store, { resolveCommandRetry })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const result = await service.requestToolCall({
      sessionId: session.id,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId: 'tool-1',
      toolName: 'run_command',
      args: {
        command: deniedCommand,
        sandbox_permissions: 'danger-full-access',
        justification: 'Needs the host toolchain.',
      },
      workingDirectory: workspace,
    })
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(result.request.uiPayload).toEqual({
      type: 'user_exec_approval',
      command: deniedCommand,
      workdir: canonicalWorkingDirectory(workspace),
    })
  })

  it('resumes the provider turn after approval with the tool result appended', async () => {
    const calls: unknown[][] = []
    const chatStream = async function* (prompt: unknown[]) {
      calls.push(prompt)
      yield { type: 'text-delta', id: 'text', text: 'Resumed reply.' } as never
    }
    const executeTool = vi.fn(async () => ({ success: true, exitCode: 0, stdout: 'ok', stderr: '' }))
    const { store } = await createHarness()
    const service = createService(store, { executeTool, chatStream })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      {
        agentMode: { value: 'on', locked: false, lockReason: null },
        commandApprovalMode: 'smart',
        workingDirectories: [workspace],
      },
      null
    )
    const run = await seedRunningRun(store, session.id)
    const paused = await pauseRequest(service, store, session.id, run)
    if (paused.result.status !== 'pending') throw new Error('Expected pending')
    expect(calls).toEqual([])
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: paused.result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    // The answer settles before the resumed provider turn starts.
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        { role: 'user', content: 'run the command' },
        expect.objectContaining({
          role: 'assistant',
          content: [expect.objectContaining({ type: 'tool-call', toolCallId: 'tool-1', toolName: 'run_command' })],
        }),
        expect.objectContaining({
          role: 'tool',
          content: [
            expect.objectContaining({
              type: 'tool-result',
              toolCallId: 'tool-1',
              toolName: 'run_command',
              output: { type: 'json', value: { success: true, exitCode: 0, stdout: 'ok', stderr: '' } },
            }),
          ],
        }),
      ])
    )
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-call', toolCallId: 'tool-1', state: 'result' }),
        expect.objectContaining({ type: 'text', text: 'Resumed reply.' }),
      ])
    )
  })
})

describe('main-host command admission follows the session approval mode', () => {
  const safety = defaultSafety()
  const decide = (command: string, approvalMode: 'smart' | 'always_ask' | 'full_access') =>
    evaluateMainHostToolAdmission({ toolName: 'run_command', args: { command }, safety, approvalMode })

  it.each(['git commit -m x', 'pnpm build', 'pnpm test'])(
    'prompts for %s in smart and always_ask and allows it in full_access',
    (command) => {
      for (const approvalMode of ['smart', 'always_ask'] as const) {
        expect(decide(command, approvalMode)).toMatchObject({
          outcome: 'approval-required',
          reason: 'Explicit approval is required for this command.',
        })
      }
      expect(decide(command, 'full_access').outcome).toBe('allowed')
    }
  )

  it.each(['pnpm exec vitest run a.test.ts | Select-Object -Last 40', 'Get-Content file.txt'])(
    'allows %s in every approval mode',
    (command) => {
      for (const approvalMode of ['smart', 'always_ask', 'full_access'] as const) {
        expect(decide(command, approvalMode).outcome).toBe('allowed')
      }
    }
  )
})

describe('scheduled_tasks admission (Phase 2)', () => {
  const safety = defaultSafety()
  const decide = (action: string, approvalMode: 'smart' | 'always_ask' | 'full_access', tainted = false) =>
    evaluateMainHostToolAdmission({ toolName: 'scheduled_tasks', args: { action }, safety, approvalMode, tainted })

  it('asks before saving a scheduled prompt outside Full access', () => {
    for (const action of ['create', 'update']) {
      expect(decide(action, 'smart')).toMatchObject({ outcome: 'approval-required', reason: 'Approve this scheduled task.' })
      expect(decide(action, 'full_access').outcome).toBe('allowed')
    }
  })

  it('lists, pauses and deletes without asking', () => {
    for (const action of ['list', 'pause', 'delete', 'run_now']) expect(decide(action, 'smart').outcome).toBe('allowed')
  })
})

describe('main-host MCP tool approval (7g pass 3)', () => {
  const mcpToolName = 'mcp__fixture__echo'
  const mcpArgs = { text: 'hello' }

  function createMcpHost(options: { revision?: string; running?: boolean; configured?: boolean } = {}) {
    const state = {
      revision: options.revision ?? 'rev-1',
      running: options.running ?? true,
      configured: options.configured ?? true,
    }
    const host: BasicChatMcpHost = {
      getAvailableTools: () => ({}),
      describeTool: (name) =>
        state.running && name === mcpToolName
          ? {
              serverId: 'fixture',
              serverName: 'Fixture',
              toolName: 'echo',
              configRevision: state.revision,
              running: true,
            }
          : undefined,
      serverState: (serverId) =>
        serverId === 'fixture' && state.configured
          ? { configRevision: state.revision, running: state.running }
          : undefined,
    }
    return { host, state }
  }

  async function pauseMcp(
    service: BasicChatRunService,
    store: BasicChatStorage,
    sessionId: string,
    run: { id: string; reply: { id: string } },
    overrides: { toolCallId?: string; args?: Record<string, unknown>; unattended?: boolean; tainted?: boolean } = {}
  ) {
    const toolCallId = overrides.toolCallId ?? 'mcp-1'
    const args = overrides.args ?? mcpArgs
    const result = await service.requestToolCall({
      sessionId,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId,
      toolName: mcpToolName,
      args,
      workingDirectory: workspace,
      ...(overrides.unattended ? { unattended: true } : {}),
      ...(overrides.tainted ? { tainted: true } : {}),
    })
    return { result, toolCallId, args }
  }

  async function setupMcp(options: {
    clock?: () => number
    safety?: () => SafetyLists
    mcp?: ReturnType<typeof createMcpHost>
    executeTool?: (input: { toolCallId: string; toolName: string; args: Record<string, unknown> }) => Promise<unknown>
  } = {}) {
    const { store } = await createHarness()
    const mcp = options.mcp ?? createMcpHost()
    const executeTool = vi.fn(options.executeTool ?? (async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] })))
    const service = createService(store, {
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.safety ? { safety: options.safety } : {}),
      mcp: mcp.host,
      executeTool,
    })
    const session = await service.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    return { store, service, session, mcp, executeTool }
  }

  it('pauses an unclassified remote call as a persisted mcp_tool_approval request without secrets', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId, args } = await pauseMcp(service, store, session.id, run)
    expect(result.status).toBe('pending')
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(result.request).toMatchObject({
      toolName: mcpToolName,
      status: 'pending',
      argumentsDigest: approvalArgumentsDigest(args),
      mcp: { serverId: 'fixture', configRevision: 'rev-1' },
      uiPayload: { type: 'mcp_tool_approval', serverId: 'fixture', serverName: 'Fixture', toolName: 'echo', argsPreview: '{"text":"hello"}' },
    })
    expect(result.request.policy).toMatchObject({ approvalMode: 'smart', tainted: false })
    expect(executeTool).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'paused', pauseReason: result.request.uiPayload })
  })

  it('denies an unreviewed remote call for an unattended run without creating a request', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run, { unattended: true })
    expect(result).toMatchObject({ status: 'denied', reason: UNCLASSIFIED_REMOTE_TOOL_DENY_REASON })
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'error',
      result: { isError: true, error: expect.stringContaining(UNCLASSIFIED_REMOTE_TOOL_DENY_REASON) },
    })
  })

  it('denies an interactive MCP call when the server is not running', async () => {
    const { store, service, session, executeTool } = await setupMcp({ mcp: createMcpHost({ running: false }) })
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseMcp(service, store, session.id, run)
    expect(result).toMatchObject({ status: 'denied', reason: 'MCP server is not running.' })
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
  })

  it('approves once: calls the tool once, projects the result, taints the run; a second answer conflicts', async () => {
    let clock = 1_000_000
    const { store, service, session, executeTool } = await setupMcp({ clock: () => clock })
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const requestId = result.request.requestId
    clock += 1_000
    const answer = await service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-a' })
    expect(answer.status).toBe('approved')
    if (answer.status !== 'approved') throw new Error('Expected approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: session.id, runId: run.id, toolCallId, toolName: mcpToolName, args: mcpArgs })
    )
    expect(answer.request).toMatchObject({
      status: 'approved',
      answeredBy: 'client-a',
      resolvedAt: clock,
      execution: { intentAt: clock, completedAt: clock, outcome: 'completed' },
    })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({
      state: 'result',
      result: { isError: false, content: [{ type: 'text', text: 'ok' }] },
      pauseReason: undefined,
    })
    expect(reply.basicChatRun?.tainted).toBe(true)
    expect(read?.session.runs[0]?.tainted).toBe(true)
    const second = await service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-b' })
    expect(second).toMatchObject({ status: 'conflict', request: { status: 'approved', answeredBy: 'client-a' } })
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('denies without calling the tool and records the answering client', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'deny',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({ status: 'denied', request: { status: 'denied', answeredBy: 'client-a' } })
    expect(executeTool).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'error', result: { isError: true, error: 'MCP tool denied by user.' } })
    expect(reply.basicChatRun?.tainted).toBeUndefined()
  })

  it('expires an overdue request without calling the tool', async () => {
    let clock = 1_000_000
    const { store, service, session, executeTool } = await setupMcp({ clock: () => clock })
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    clock = result.request.expiresAt + 1
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({ status: 'expired', request: { status: 'expired', resolvedAt: clock } })
    expect(executeTool).not.toHaveBeenCalled()
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'error', result: { error: expect.stringContaining('expired') } })
  })

  it('lets the first concurrent answer win and returns a conflict without a second call', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    const requestId = result.request.requestId
    const [approve, deny] = await Promise.all([
      service.answerApproval({ sessionId: session.id, requestId, decision: 'approve', clientId: 'client-a' }),
      service.answerApproval({ sessionId: session.id, requestId, decision: 'deny', clientId: 'client-b' }),
    ])
    expect(approve.status).toBe('approved')
    expect(deny.status).toBe('conflict')
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('invalidates a pending MCP request when a sibling call tainted the run after its creation', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const first = await pauseMcp(service, store, session.id, run, { toolCallId: 'mcp-1', args: { text: 'one' } })
    const second = await pauseMcp(service, store, session.id, run, { toolCallId: 'mcp-2', args: { text: 'two' } })
    if (first.result.status !== 'pending' || second.result.status !== 'pending') throw new Error('Expected pending')
    expect(second.result.request.policy.tainted).toBe(false)
    const approved = await service.answerApproval({
      sessionId: session.id,
      requestId: first.result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(approved.status).toBe('approved')
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: second.result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('untrusted tool output'),
      request: { status: 'denied', resolutionReason: expect.stringContaining('untrusted tool output') },
    })
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it.each([
    ['server configuration', (mcp: ReturnType<typeof createMcpHost>) => { mcp.state.revision = 'rev-2' }, 'configuration changed'],
    ['server running state', (mcp: ReturnType<typeof createMcpHost>) => { mcp.state.running = false }, 'not running'],
    ['server presence', (mcp: ReturnType<typeof createMcpHost>) => { mcp.state.configured = false }, 'no longer configured'],
  ] as const)('invalidates the request when the %s drifts', async (_name, drift, reasonText) => {
    const { store, service, session, executeTool, mcp } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    drift(mcp)
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining(reasonText),
      request: { status: 'denied', resolutionReason: expect.stringContaining(reasonText) },
    })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('invalidates the request when the reviewed MCP arguments changed', async () => {
    const { store, service, session, executeTool } = await setupMcp()
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    await store.updateMessage!(session.id, run.reply.id, (current) => {
      if (!current) throw new Error('Missing reply')
      return {
        ...current,
        contentParts: current.contentParts.map((part) =>
          part.type === 'tool-call' && part.toolCallId === toolCallId ? { ...part, args: { text: 'changed' } } : part
        ),
      }
    })
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('arguments changed'),
      request: { status: 'denied' },
    })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('never re-runs an MCP call crashed at intent; recovery records outcome unknown', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { isError: false, content: [] }
    })
    let clock = 1_000_000
    const { store, service, session, mcp } = await setupMcp({ clock: () => clock, executeTool })
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let calls = 0
    const crashing = proxyStore(store, {
      updateApprovalRequest: async (args, base) => {
        calls += 1
        const outcome = await base(...args)
        if (calls === 2 && outcome.applied) throw new Error('simulated crash after intent')
        return outcome
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, mcp: mcp.host, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash after intent')
    expect(executed).toEqual([])
    const restarted = createService(store, { clock: () => clock, mcp: mcp.host, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual([])
    expect((await store.readApprovalRequests!(session.id))[0]?.execution).toMatchObject({ outcome: 'unknown' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Outcome unknown') } })
  })

  it('never re-runs an MCP call crashed after its effect; recovery records outcome unknown', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { isError: false, content: [] }
    })
    let clock = 1_000_000
    const { store, service, session, mcp } = await setupMcp({ clock: () => clock, executeTool })
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let cut = false
    const crashing = proxyStore(store, {
      updateMessage: async (args, base) => {
        if (!cut) {
          cut = true
          throw new Error('simulated crash before result persisted')
        }
        return base(...args)
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, mcp: mcp.host, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash before result persisted')
    expect(executed).toEqual(['run'])
    const restarted = createService(store, { clock: () => clock, mcp: mcp.host, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual(['run'])
    expect((await store.readApprovalRequests!(session.id))[0]?.execution).toMatchObject({ outcome: 'unknown' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Outcome unknown') } })
  })

  it('does not re-run an MCP call crashed after its result landed; recovery completes it', async () => {
    const executed: string[] = []
    const executeTool = vi.fn(async () => {
      executed.push('run')
      return { isError: false, content: [] }
    })
    let clock = 1_000_000
    const { store, service, session, mcp } = await setupMcp({ clock: () => clock, executeTool })
    const run = await seedRunningRun(store, session.id)
    const { result, toolCallId } = await pauseMcp(service, store, session.id, run)
    if (result.status !== 'pending') throw new Error('Expected pending')
    let calls = 0
    const crashing = proxyStore(store, {
      updateApprovalRequest: async (args, base) => {
        calls += 1
        if (calls === 3) throw new Error('simulated crash before completion')
        return base(...args)
      },
    })
    const crashingService = createService(crashing, { clock: () => clock, mcp: mcp.host, executeTool })
    await expect(
      crashingService.answerApproval({
        sessionId: session.id,
        requestId: result.request.requestId,
        decision: 'approve',
        clientId: 'client-a',
      })
    ).rejects.toThrow('simulated crash before completion')
    expect(executed).toEqual(['run'])
    const restarted = createService(store, { clock: () => clock, mcp: mcp.host, executeTool })
    await store.recover()
    await restarted.recoverQueuedWork()
    expect(executed).toEqual(['run'])
    expect((await store.readApprovalRequests!(session.id))[0]?.execution).toMatchObject({ outcome: 'completed' })
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, toolCallId)).toMatchObject({ state: 'result', result: { isError: false, content: [] } })
  })
})

describe('fixture MCP server through the main service and dispatcher (7g pass 3)', () => {
  const fixtureScript = `
import readline from 'node:readline'
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const tools = [{ name: 'echo', description: 'Echo the supplied text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const { id, method, params } = message
  if (method === 'initialize') return send(id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } })
  if (method === 'tools/list') return send(id, { tools })
  if (method === 'tools/call') {
    if (params?.name === 'echo') return send(id, { content: [{ type: 'text', text: String(params?.arguments?.text ?? '') }], isError: false })
    return send(id, { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] })
  }
})
`

  async function setupFixture() {
    const directory = mkdtempSync(path.join(tmpdir(), 'lumina-mcp-approval-'))
    const script = path.join(directory, 'fixture-server.mjs')
    writeFileSync(script, fixtureScript)
    const service = new McpService()
    closeConnections.push(() => {
      void service.stop().catch(() => undefined)
    })
    await service.startServer({
      id: 'fixture',
      name: 'Fixture',
      enabled: true,
      protocolMode: 'legacy',
      transport: { type: 'stdio', command: process.execPath, args: [script] },
    })
    let calls = 0
    const executeTool = vi.fn(async (input: Parameters<typeof executeMainHostTool>[0]) =>
      executeMainHostTool(input, {
        mcp: {
          callTool: async (toolName, args) => {
            calls += 1
            return await service.callTool(toolName, args)
          },
        },
      })
    )
    const { store } = await createHarness()
    const runner = createService(store, { mcp: service, executeTool })
    const session = await runner.create(selection)
    await store.updateSessionSettings(
      session.id,
      { commandApprovalMode: 'smart', workingDirectories: [workspace] },
      null
    )
    return { store, runner, session, service, executeTool, calls: () => calls }
  }

  it('approve-once calls the fixture tool once through McpService and projects its content', async () => {
    const { store, runner, session, executeTool, calls } = await setupFixture()
    const run = await seedRunningRun(store, session.id)
    const result = await runner.requestToolCall({
      sessionId: session.id,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId: 'mcp-1',
      toolName: 'mcp__fixture__echo',
      args: { text: 'hello' },
      workingDirectory: workspace,
    })
    if (result.status !== 'pending') throw new Error('Expected pending')
    expect(result.request.uiPayload).toMatchObject({
      type: 'mcp_tool_approval',
      serverId: 'fixture',
      serverName: 'Fixture',
      toolName: 'echo',
      argsPreview: '{"text":"hello"}',
    })
    expect(executeTool).not.toHaveBeenCalled()
    expect(calls()).toBe(0)
    const answer = await runner.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(calls()).toBe(1)
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'mcp__fixture__echo', args: { text: 'hello' } })
    )
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === run.reply.id)
    if (!reply) throw new Error('Missing reply')
    expect(replyPart(reply, 'mcp-1')).toMatchObject({
      state: 'result',
      result: { isError: false, content: [{ type: 'text', text: 'hello' }] },
    })
    expect(reply.basicChatRun?.tainted).toBe(true)
    const second = await runner.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'approve',
      clientId: 'client-b',
    })
    expect(second.status).toBe('conflict')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(calls()).toBe(1)
  })

  it('deny never calls the fixture tool', async () => {
    const { store, runner, session, calls } = await setupFixture()
    const run = await seedRunningRun(store, session.id)
    const result = await runner.requestToolCall({
      sessionId: session.id,
      runId: run.id,
      replyMessageId: run.reply.id,
      toolCallId: 'mcp-1',
      toolName: 'mcp__fixture__echo',
      args: { text: 'hello' },
      workingDirectory: workspace,
    })
    if (result.status !== 'pending') throw new Error('Expected pending')
    const answer = await runner.answerApproval({
      sessionId: session.id,
      requestId: result.request.requestId,
      decision: 'deny',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('denied')
    expect(calls()).toBe(0)
  })
})
