// Slice 7g pass 4: main-host PTC bridge. Real ptc-worker.mjs child process
// behind PtcSupervisor; main admission dispatches every bridged inner call.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { SessionEventBus } from '@chatbox/core/application/session'
import type { BasicChatStorage } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import type { BasicChatToolProgressEvent } from '@shared/basic-chat-runs'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import type { Settings } from '@shared/types'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { approvalArgumentsDigest, type BasicChatToolExecutionInput } from './basic-chat-approval'
import { BasicChatRunService } from './basic-chat-run-service'
import { MainPtcHost } from './ptc/main-ptc-host'
import { type PtcExecutionLogLike, PtcSupervisor } from './sandbox/ptc-supervisor'
import type { ModelMessage } from 'ai'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const workspace = path.join(tmpdir(), 'lumina-ptc-bridge-workspace')
const deniedCommand = 'Set-Content -Path note.txt -Value test'
const deniedCommand2 = 'Add-Content -Path note.txt -Value more'
const workerPath = path.resolve(__dirname, '../../assets/ptc/ptc-worker.mjs')

const text = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })
const toolCallPart = (toolCallId: string, toolName: string, input: unknown): ModelStreamPart =>
  ({ type: 'tool-call', toolCallId, toolName, input }) as ModelStreamPart
const toolFinish = (): ModelStreamPart => ({ type: 'finish', finishReason: 'tool-calls' }) as ModelStreamPart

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

function createSupervisor(): PtcSupervisor {
  let counter = 0
  return new PtcSupervisor({
    resolveWorkerPath: () => workerPath,
    createLog: (): PtcExecutionLogLike => {
      counter += 1
      return { path: path.join(tmpdir(), `lumina-ptc-log-${counter}.txt`), append: () => {} }
    },
  })
}

interface SetupOptions {
  script: ModelStreamPart[][]
  settings?: Record<string, unknown>
  clock?: () => number
  safety?: () => SafetyLists
  executeTool?: (input: BasicChatToolExecutionInput) => Promise<unknown>
  store?: BasicChatStorage
  supervisor?: PtcSupervisor
  sessionId?: string
  openSession?: (sessionId: string) => Promise<void>
}

async function setupPtc(options: SetupOptions) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  let store: BasicChatStorage
  if (options.store) {
    store = options.store
  } else {
    const rows = new IndexedDBSessionRowStore()
    closeConnections.push(() => rows.close())
    const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
    store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  }
  const calls: ModelMessage[][] = []
  let call = 0
  const chatStream = async function* (_prompt: ModelMessage[], _streamOptions: ChatStreamOptions) {
    calls.push(_prompt)
    const step = options.script[Math.min(call, options.script.length - 1)]
    call += 1
    for (const part of step) yield part
  }
  const resolveProvider = vi.fn(async () => ({ model: { chatStream, paint: async () => [] }, concurrency: 1 }))
  const globalSettings = { runBudgets: { approvalMinutes: 1 } } as unknown as Settings
  const executeTool = vi.fn(
    options.executeTool ??
      (async (input: BasicChatToolExecutionInput) => ({
        success: true,
        exitCode: 0,
        stdout: input.args.command ?? '',
        stderr: '',
        content: `read:${String(input.args.file_path ?? '')}`,
      }))
  )
  const supervisor = options.supervisor ?? createSupervisor()
  closeConnections.push(() => supervisor.killAll())
  const host = new MainPtcHost(supervisor)
  const progress: BasicChatToolProgressEvent[] = []
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    resolveProvider,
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
      executeTool,
      ...(options.clock ? { now: options.clock } : {}),
      ptc: host,
      onToolProgress: (event) => progress.push(event),
    }
  )
  let sessionId = options.sessionId
  if (!sessionId) {
    const session = await service.create(selection)
    sessionId = session.id
    await store.updateSessionSettings!(
      sessionId,
      {
        agentMode: { value: 'on', locked: false, lockReason: null },
        commandApprovalMode: 'smart',
        workingDirectories: [workspace],
        ...options.settings,
      },
      null
    )
  }
  return { service, store, sessionId, calls, executeTool, supervisor, host, progress, resolveProvider }
}

function runProgramCode(code: string) {
  return [
    [toolCallPart('call-1', 'run_program', { code }), toolFinish()],
    [text('Done.')],
  ]
}

async function sendTurn(service: BasicChatRunService, sessionId: string) {
  const sent = await service.send({ sessionId, commandId: randomUUID(), text: 'Run the program.' })
  if (!('user' in sent)) throw new Error('Expected admission')
  return sent
}

function partOf(store: BasicChatStorage, sessionId: string, replyId: string, toolCallId: string) {
  return store.read(sessionId).then((read) => {
    const reply = read?.messages.find((message) => message.id === replyId)
    return reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === toolCallId) as
      | Record<string, unknown>
      | undefined
  })
}

function proxyUpdate(
  store: BasicChatStorage,
  failAt: number
): { store: BasicChatStorage; calls: () => number } {
  let count = 0
  const patched = new Proxy(store as BasicChatSessionRows, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property === 'updateApprovalRequest') {
        const base = target.updateApprovalRequest?.bind(target)
        if (!base) throw new Error('Approval request storage is unavailable')
        return (...args: Parameters<NonNullable<BasicChatStorage['updateApprovalRequest']>>) => {
          count += 1
          if (count === failAt) return Promise.reject(new Error('simulated crash'))
          return base(...args)
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { store: patched, calls: () => count }
}

describe('main-host PTC bridge (7g pass 4)', () => {
  it('pauses on an inner approval, approves once, resumes the worker and completes', async () => {
    const { service, store, sessionId, executeTool, supervisor, host, progress } = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return 'got:' + r.stdout;`),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1), { timeout: 10_000 })
    const request = (await store.readApprovalRequests!(sessionId))[0]
    expect(request).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'run_command',
      status: 'pending',
      argumentsDigest: approvalArgumentsDigest({ command: deniedCommand }),
      nested: {
        executionId: expect.stringMatching(/^main-ptc-call-1-/),
        callId: expect.stringMatching(/#0$/),
        callIndex: 0,
        args: { command: deniedCommand },
      },
      uiPayload: { type: 'user_exec_approval', command: deniedCommand },
    })
    expect(executeTool).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(host.parkedCount).toBe(1), { timeout: 10_000 })
    expect(supervisor.activeCount).toBe(1)
    const pausedPart = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(pausedPart).toMatchObject({
      toolName: 'run_program',
      state: 'paused',
      pauseReason: { type: 'user_exec_approval', command: deniedCommand },
      progress: { operations: 1, lastTool: 'run_command' },
    })
    expect(progress[0]).toMatchObject({ sessionId, toolCallId: 'call-1', progress: { operations: 1, lastTool: 'run_command' } })
    const answer = await service.answerApproval({
      sessionId,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'run_command', args: { command: deniedCommand }, toolCallId: request.nested!.callId })
    )
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'), { timeout: 10_000 })
    await vi.waitFor(async () => expect(supervisor.activeCount).toBe(0), { timeout: 10_000 }).catch(() => {})
    expect(supervisor.activeCount).toBe(0)
    expect(host.parkedCount).toBe(0)
    const completed = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(completed).toMatchObject({
      state: 'result',
      result: { status: 'completed', result: `got:${deniedCommand}` },
    })
    expect(completed?.progress).toBeUndefined()
    const finished = (await store.readApprovalRequests!(sessionId))[0]
    expect(finished).toMatchObject({
      status: 'approved',
      execution: { outcome: 'completed' },
    })
    const read = await store.read(sessionId)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Done.' })]))
  }, 30_000)

  it('resumes a second sequential nested pause with a fresh request on the same outer part', async () => {
    const { service, store, sessionId, executeTool } = await setupPtc({
      script: runProgramCode(
        `const a = await run_command({ command: ${JSON.stringify(deniedCommand)} });\n` +
          `const b = await run_command({ command: ${JSON.stringify(deniedCommand2)} });\n` +
          `return a.stdout + '|' + b.stdout;`
      ),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1))
    const first = (await store.readApprovalRequests!(sessionId))[0]
    expect(first.nested).toMatchObject({ callIndex: 0 })
    await service.answerApproval({ sessionId, requestId: first.requestId, decision: 'approve', clientId: 'client-a' })
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(2))
    const requests = await store.readApprovalRequests!(sessionId)
    const second = requests.find((request) => request.requestId !== first.requestId)
    if (!second) throw new Error('Expected second nested request')
    expect(second).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'run_command',
      status: 'pending',
      nested: { callIndex: 1, args: { command: deniedCommand2 } },
      uiPayload: { type: 'user_exec_approval', command: deniedCommand2 },
    })
    expect(executeTool).toHaveBeenCalledOnce()
    expect((await partOf(store, sessionId, sent.reply.id, 'call-1'))?.state).toBe('paused')
    await service.answerApproval({ sessionId, requestId: second.requestId, decision: 'approve', clientId: 'client-a' })
    expect(executeTool).toHaveBeenCalledTimes(2)
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({
      state: 'result',
      result: { status: 'completed', result: `${deniedCommand}|${deniedCommand2}` },
    })
  }, 30_000)

  it('deny cancels the parked worker and leaves no active execution', async () => {
    const { service, store, sessionId, executeTool, supervisor, host } = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(sessionId))[0]
    const answer = await service.answerApproval({ sessionId, requestId: request.requestId, decision: 'deny', clientId: 'client-a' })
    expect(answer.status).toBe('denied')
    await vi.waitFor(async () => expect(supervisor.activeCount).toBe(0))
    expect(host.parkedCount).toBe(0)
    expect(executeTool).not.toHaveBeenCalled()
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({ state: 'error' })
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
  }, 30_000)

  it('Stop kills a running worker, ends the turn canceled and starts no next step', async () => {
    let innerStarted!: () => void
    const innerRunning = new Promise<void>((resolve) => {
      innerStarted = resolve
    })
    const { service, store, sessionId, executeTool, supervisor, calls } = await setupPtc({
      settings: { commandApprovalMode: 'full_access' },
      executeTool: async (input) => {
        if (input.toolName !== 'run_command') return { ok: true }
        innerStarted()
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) resolve()
          else input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { success: false, cancelled: true, error: 'Canceled by user' }
      },
      script: runProgramCode(`const r = await run_command({ command: 'sleep 30' }); return r.stdout;`),
    })
    const sent = await sendTurn(service, sessionId)
    await innerRunning
    expect(supervisor.activeCount).toBe(1)
    const abortAt = Date.now()
    expect(service.cancel(sent.id)).toBe(true)
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('canceled'), {
      timeout: 2_000,
    })
    expect(Date.now() - abortAt).toBeLessThan(1_000)
    await vi.waitFor(() => expect(supervisor.activeCount).toBe(0), { timeout: 2_000 })
    // Stop ends the loop: the provider is never called for a second step.
    expect(calls).toHaveLength(1)
    expect(executeTool).toHaveBeenCalledOnce()
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({ state: 'result', result: { cancelled: true, error: 'Canceled by user' } })
  }, 30_000)

  it('expiry cancels the parked worker through readApprovals', async () => {
    let clock = 1_000_000
    const { service, store, sessionId, supervisor, host } = await setupPtc({
      clock: () => clock,
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1))
    expect(supervisor.activeCount).toBe(1)
    clock += 120_000
    const requests = await service.readApprovals({ sessionId })
    expect(requests[0]?.status).toBe('expired')
    expect(supervisor.activeCount).toBe(0)
    expect(host.parkedCount).toBe(0)
  }, 30_000)

  it('denies an unverifiable inner command in an unattended run with no request', async () => {
    const { service, store, sessionId, executeTool } = await setupPtc({
      settings: { executorJudge: { mode: 'autonomous' } },
      script: runProgramCode(
        `return await run_command({ command: ${JSON.stringify(deniedCommand)} }).catch((e) => 'denied:' + e.message);`
      ),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
    expect(await store.readApprovalRequests!(sessionId)).toEqual([])
    expect(executeTool).not.toHaveBeenCalled()
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({
      state: 'result',
      result: {
        status: 'completed',
        result: 'denied:Unverifiable tools are unavailable to unattended runs.',
      },
    })
  }, 30_000)
})

describe('main-host PTC inner read taint (7g follow-up)', () => {
  it('taints the run on a successful inner read and denies a later unverifiable inner command', async () => {
    const { service, store, sessionId, executeTool } = await setupPtc({
      script: runProgramCode(
        `const a = await read_file({ file_path: 'note.txt' });\n` +
          `let msg = '';\n` +
          `try { await run_command({ command: ${JSON.stringify(deniedCommand)} }) } catch (e) { msg = e.message }\n` +
          `return a.content + '|' + msg;`
      ),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
    expect(await store.readApprovalRequests!(sessionId)).toEqual([])
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'read_file' }))
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({
      state: 'result',
      result: {
        status: 'completed',
        result: expect.stringContaining('cannot verify outbound destinations after reading untrusted content'),
      },
    })
    expect((await store.read(sessionId))?.session.runs[0].tainted).toBe(true)
  }, 30_000)

  it('persists inner-read taint in run state and later request policy context across restart', async () => {
    const initial = await setupPtc({
      script: runProgramCode(
        `const a = await read_file({ file_path: 'note.txt' });\n` +
          `const r = await run_command({ command: 'pnpm exec tsc --noEmit' });\n` +
          `return a.content + '|' + r.stdout;`
      ),
    })
    const first = await sendTurn(initial.service, initial.sessionId)
    await vi.waitFor(async () => expect(await initial.store.readApprovalRequests!(initial.sessionId)).toHaveLength(1))
    const request = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    // The read tainted the run before this nested request was created.
    expect(request).toMatchObject({ toolName: 'run_command', status: 'pending', policy: { tainted: true } })
    expect((await initial.store.read(initial.sessionId))?.session.runs[0].tainted).toBe(true)
    initial.supervisor.killAll()
    const restarted = await setupPtc({
      store: initial.store,
      sessionId: initial.sessionId,
      script: [[text('Done.')]],
    })
    await restarted.service.recoverApprovals()
    expect((await initial.store.read(initial.sessionId))?.session.runs[0].tainted).toBe(true)
    const answer = await restarted.service.answerApproval({
      sessionId: initial.sessionId,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(restarted.executeTool).toHaveBeenCalledOnce()
    expect(restarted.executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'run_command', args: { command: 'pnpm exec tsc --noEmit' } })
    )
    await vi.waitFor(async () => expect((await restarted.service.read(initial.sessionId))?.runs[0].status).toBe('completed'))
    expect(await partOf(initial.store, initial.sessionId, first.reply.id, 'call-1')).toMatchObject({ state: 'error' })
  }, 30_000)

  it('invalidates a nested request created untainted when the run becomes tainted before the answer', async () => {
    const { service, store, sessionId, executeTool, supervisor } = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(sessionId))[0]
    expect(request.policy.tainted).toBe(false)
    // The run becomes tainted while the request is pending (untrusted output recorded).
    await store.updateMessage!(sessionId, sent.reply.id, (current) => {
      if (!current?.basicChatRun) throw new Error('Missing reply run')
      return { ...current, basicChatRun: { ...current.basicChatRun, tainted: true } }
    })
    const answer = await service.answerApproval({
      sessionId,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining('untrusted tool output'),
      request: { status: 'denied', resolutionReason: expect.stringContaining('untrusted tool output') },
    })
    expect(executeTool).not.toHaveBeenCalled()
    await vi.waitFor(async () => expect(supervisor.activeCount).toBe(0))
  }, 30_000)
})

describe('main-host PTC bridge concurrency (7g pass 4 gate)', () => {
  it('serializes concurrent Promise.all calls without loss or duplication', async () => {
    const first = path.join(tmpdir(), `lumina-ptc-a-${randomUUID()}.txt`)
    const second = path.join(tmpdir(), `lumina-ptc-b-${randomUUID()}.txt`)
    const { service, store, sessionId, executeTool, progress } = await setupPtc({
      script: runProgramCode(
        `const [a, b] = await Promise.all([\n` +
          `  read_file({ file_path: ${JSON.stringify(first)} }),\n` +
          `  read_file({ file_path: ${JSON.stringify(second)} }),\n` +
          `]);\nreturn a.content + '|' + b.content;`
      ),
    })
    await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledTimes(2)
    expect(executeTool.mock.calls.map(([input]) => input.args.file_path)).toEqual([first, second])
    const read = await store.read(sessionId)
    const reply = read?.messages.find((message) => message.role === 'assistant' && message.contentParts.some((part) => part.type === 'tool-call'))
    const part = reply?.contentParts.find((candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1')
    expect(part).toMatchObject({
      state: 'result',
      result: { status: 'completed', result: `read:${first}|read:${second}` },
    })
    expect(progress.map((event) => event.progress.operations)).toEqual([1, 2])
  }, 30_000)

  it('queues concurrent calls behind a first pause and drains them in order after approval', async () => {
    const file = path.join(tmpdir(), `lumina-ptc-c-${randomUUID()}.txt`)
    const { service, store, sessionId, executeTool, host } = await setupPtc({
      script: runProgramCode(
        `const [cmd, file] = await Promise.all([\n` +
          `  run_command({ command: ${JSON.stringify(deniedCommand)} }),\n` +
          `  read_file({ file_path: ${JSON.stringify(file)} }),\n` +
          `]);\nreturn cmd.stdout + '|' + file.content;`
      ),
    })
    const sent = await sendTurn(service, sessionId)
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(sessionId)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(sessionId))[0]
    expect(request.nested).toMatchObject({ callIndex: 0 })
    // The concurrent second call waits behind the parked first call: nothing ran.
    await new Promise((resolveWait) => setTimeout(resolveWait, 150))
    expect(executeTool).not.toHaveBeenCalled()
    expect(host.parkedCount).toBe(1)
    await service.answerApproval({ sessionId, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    await vi.waitFor(async () => expect((await service.read(sessionId))?.runs[0].status).toBe('completed'))
    expect(executeTool.mock.calls.map(([input]) => input.toolName)).toEqual(['run_command', 'read_file'])
    expect(host.parkedCount).toBe(0)
    const part = await partOf(store, sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({
      state: 'result',
      result: { status: 'completed', result: `${deniedCommand}|read:${file}` },
    })
  }, 30_000)
})

describe('main-host PTC crash recovery (7g pass 4)', () => {
  it('never executes a nested call crashed at intent: the request reconciles as unknown outcome', async () => {
    const initial = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    await sendTurn(initial.service, initial.sessionId)
    await vi.waitFor(async () => expect(await initial.store.readApprovalRequests!(initial.sessionId)).toHaveLength(1))
    const request = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    // Fail the intent write (2nd approval update: transition, intent).
    const proxied = proxyUpdate(initial.store, 2)
    const crashing = new BasicChatRunService(
      proxied.store,
      new InferenceScheduler(),
      async () => ({ model: { chatStream: async function* () {}, paint: async () => [] }, concurrency: 1 }),
      vi.fn(),
      undefined,
      undefined,
      () => ({ runBudgets: { approvalMinutes: 1 } }) as unknown as Settings,
      undefined,
      undefined,
      undefined,
      undefined,
      { readSafetyLists: defaultSafety, executeTool: initial.executeTool, ptc: initial.host }
    )
    await expect(
      crashing.answerApproval({ sessionId: initial.sessionId, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    ).rejects.toThrow('simulated crash')
    expect(initial.executeTool).not.toHaveBeenCalled()
    initial.supervisor.killAll()
    const restarted = await setupPtc({
      store: initial.store,
      sessionId: initial.sessionId,
      script: [[text('should not run')]],
    })
    await restarted.service.recoverApprovals()
    // Approved without an execution record: the parked part is reconciled unknown.
    const recovered = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    expect(recovered).toMatchObject({ status: 'approved', execution: { outcome: 'unknown' } })
    const read = await initial.store.read(initial.sessionId)
    const reply = read?.messages.find((message) => message.role === 'assistant' && message.contentParts.some((part) => part.type === 'tool-call'))
    expect(reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')).toMatchObject({
      state: 'error',
      result: { error: expect.stringContaining('Outcome unknown') },
    })
    expect(restarted.executeTool).not.toHaveBeenCalled()
    expect(restarted.supervisor.activeCount).toBe(0)
  }, 30_000)

  it('never re-executes a nested call crashed after intent and before completion', async () => {
    const initial = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    const sent = await sendTurn(initial.service, initial.sessionId)
    await vi.waitFor(async () => expect(await initial.store.readApprovalRequests!(initial.sessionId)).toHaveLength(1))
    const request = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    // Fail the completion write (3rd approval update: transition, intent, completion).
    const proxied = proxyUpdate(initial.store, 3)
    const crashing = new BasicChatRunService(
      proxied.store,
      new InferenceScheduler(),
      async () => ({ model: { chatStream: async function* () {}, paint: async () => [] }, concurrency: 1 }),
      vi.fn(),
      undefined,
      undefined,
      () => ({ runBudgets: { approvalMinutes: 1 } }) as unknown as Settings,
      undefined,
      undefined,
      undefined,
      undefined,
      { readSafetyLists: defaultSafety, executeTool: initial.executeTool, ptc: initial.host }
    )
    await expect(
      crashing.answerApproval({ sessionId: initial.sessionId, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    ).rejects.toThrow('simulated crash')
    expect(initial.executeTool).toHaveBeenCalledOnce()
    initial.supervisor.killAll()
    const restarted = await setupPtc({
      store: initial.store,
      sessionId: initial.sessionId,
      script: [[text('should not run')]],
    })
    await restarted.service.recoverApprovals()
    const recovered = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    expect(recovered).toMatchObject({ status: 'approved', execution: { outcome: 'unknown' } })
    const part = await partOf(initial.store, initial.sessionId, sent.reply.id, 'call-1')
    expect(part).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Outcome unknown') } })
    // No replay: the inner call ran exactly once and no provider step resumed.
    expect(initial.executeTool).toHaveBeenCalledOnce()
    expect(restarted.executeTool).not.toHaveBeenCalled()
    expect(restarted.calls).toHaveLength(0)
    expect(restarted.supervisor.activeCount).toBe(0)
  }, 30_000)

  it('leaves a pending nested request answerable after restart, with no program replay', async () => {
    const initial = await setupPtc({
      script: runProgramCode(`const r = await run_command({ command: ${JSON.stringify(deniedCommand)} }); return r.stdout;`),
    })
    const sent = await sendTurn(initial.service, initial.sessionId)
    await vi.waitFor(async () => expect(await initial.store.readApprovalRequests!(initial.sessionId)).toHaveLength(1))
    const request = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    initial.supervisor.killAll()
    const restarted = await setupPtc({
      store: initial.store,
      sessionId: initial.sessionId,
      script: [[text('Done.')]],
    })
    await restarted.service.recoverApprovals()
    const pending = (await initial.store.readApprovalRequests!(initial.sessionId))[0]
    expect(pending).toMatchObject({ requestId: request.requestId, status: 'pending' })
    const answer = await restarted.service.answerApproval({
      sessionId: initial.sessionId,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    // The reviewed inner call executes once; the program never restarts.
    expect(restarted.executeTool).toHaveBeenCalledOnce()
    expect(restarted.executeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'run_command', args: { command: deniedCommand } }))
    const part = await partOf(initial.store, initial.sessionId, sent.reply.id, 'call-1')
    expect(part?.state).toBe('error')
    expect(restarted.supervisor.activeCount).toBe(0)
    await vi.waitFor(async () => expect((await restarted.service.read(initial.sessionId))?.runs[0].status).toBe('completed'))
  }, 30_000)
})
