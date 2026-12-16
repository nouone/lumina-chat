// Slice 7j pass 1: one main-side gateway shared by desktop IPC and the local
// HTTP API, with transport-derived client identity and durable list/read.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import type { BasicChatStorage } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import { createMessage, type Settings } from '@shared/types'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { createBasicChatRunGateway, type BasicChatRunGateway } from './basic-chat-run-gateway'
import { BasicChatRunService } from './basic-chat-run-service'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const workspace = path.join(tmpdir(), 'lumina-gateway-workspace')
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

async function setup() {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  const executeTool = vi.fn(async () => ({ ok: true }))
  const globalSettings = { runBudgets: { approvalMinutes: 1 } } as unknown as Settings
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    async () => ({
      model: {
        chatStream: async function* () {},
        paint: async () => [],
      } as unknown as import('@shared/models/types').ModelInterface,
      concurrency: 1,
    }),
    vi.fn(),
    undefined,
    undefined,
    () => globalSettings,
    undefined,
    undefined,
    undefined,
    undefined,
    { readSafetyLists: defaultSafety, executeTool }
  )
  const gateway: BasicChatRunGateway = createBasicChatRunGateway(async () => ({ service, store }))
  const session = (await gateway.create(selection)) as { id: string }
  await store.updateSessionSettings(
    session.id,
    { commandApprovalMode: 'smart', workingDirectories: [workspace] },
    null
  )
  return { store, service, gateway, session, executeTool }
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
  toolCallId: string
) {
  const result = await service.requestToolCall({
    sessionId,
    runId: run.id,
    replyMessageId: run.reply.id,
    toolCallId,
    toolName: 'run_command',
    args: { command: deniedCommand },
    workingDirectory: workspace,
  })
  if (result.status !== 'pending') throw new Error('Expected pending')
  return result.request.requestId
}

describe('main run gateway (Slice 7j pass 1)', () => {
  it('records the transport-derived client id on each answer and never accepts one from the body', async () => {
    const { store, service, gateway, session, executeTool } = await setup()
    const first = await seedRunningRun(store, session.id)
    const second = await seedRunningRun(store, session.id)
    const third = await seedRunningRun(store, session.id)
    const firstId = await pauseRequest(service, store, session.id, first, 'tc-1')
    const secondId = await pauseRequest(service, store, session.id, second, 'tc-2')
    const thirdId = await pauseRequest(service, store, session.id, third, 'tc-3')

    // The renderer packet carries only identity and decision; anything else is rejected.
    for (const extra of [
      { clientId: 'spoofed' },
      { approved: true },
      { command: 'echo hi' },
      { workingDirectory: '/tmp' },
      { approvalMode: 'full_access' },
    ]) {
      await expect(
        gateway.answerApproval(
          { sessionId: session.id, requestId: firstId, decision: 'approve', ...extra },
          'desktop-main-window'
        )
      ).rejects.toThrow()
    }
    expect(await store.readApprovalRequests!(session.id).then((all) => all.every((r) => r.status === 'pending'))).toBe(
      true
    )
    expect(executeTool).not.toHaveBeenCalled()

    const desktop = await gateway.answerApproval(
      { sessionId: session.id, requestId: firstId, decision: 'deny' },
      'desktop-main-window'
    )
    expect(desktop).toMatchObject({ status: 'denied', request: { answeredBy: 'desktop-main-window' } })
    const browser = await gateway.answerApproval(
      { sessionId: session.id, requestId: secondId, decision: 'approve' },
      'http-browser:01ab23cd'
    )
    expect(browser).toMatchObject({ status: 'approved', request: { answeredBy: 'http-browser:01ab23cd' } })
    const token = await gateway.answerApproval(
      { sessionId: session.id, requestId: thirdId, decision: 'deny' },
      'http-token'
    )
    expect(token).toMatchObject({ status: 'denied', request: { answeredBy: 'http-token' } })

    const stored = await store.readApprovalRequests!(session.id)
    expect(stored.find((r) => r.requestId === firstId)).toMatchObject({ answeredBy: 'desktop-main-window' })
    expect(stored.find((r) => r.requestId === secondId)).toMatchObject({ answeredBy: 'http-browser:01ab23cd' })
    expect(stored.find((r) => r.requestId === thirdId)).toMatchObject({ answeredBy: 'http-token' })

    // A second transport answering the same request gets conflict and no execution.
    const conflict = await gateway.answerApproval(
      { sessionId: session.id, requestId: secondId, decision: 'deny' },
      'http-token'
    )
    expect(conflict).toMatchObject({ status: 'conflict', request: { status: 'approved' } })
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('serves the session list and a chat read with pending approvals from durable storage', async () => {
    const { store, service, gateway, session } = await setup()
    const run = await seedRunningRun(store, session.id)
    const requestId = await pauseRequest(service, store, session.id, run, 'tc-read')

    const list = await gateway.list({})
    expect(list.status).toBe(200)
    expect(list.body).toMatchObject({
      items: [expect.objectContaining({ id: session.id, name: 'New Chat', generating: false })],
      folders: [],
    })

    const read = await gateway.readChat({ chatId: session.id })
    expect(read.status).toBe(200)
    const body = read.body as {
      id: string
      waitingForApproval: boolean
      approvals: Array<{ requestId: string; status: string; uiPayload: { command: string } }>
      messages: Array<{ role: string; text: string }>
    }
    expect(body.id).toBe(session.id)
    expect(body.waitingForApproval).toBe(true)
    expect(body.approvals).toHaveLength(1)
    expect(body.approvals[0]).toMatchObject({
      requestId,
      status: 'pending',
      uiPayload: { command: deniedCommand },
    })
    expect(body.messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: 'user', text: 'run the command' })])
    )

    // Answering through the gateway settles the request visible to the next read.
    const answered = await gateway.answerApproval(
      { sessionId: session.id, requestId, decision: 'deny' },
      'http-browser:abcd0001'
    )
    expect(answered).toMatchObject({ status: 'denied' })
    const after = await gateway.readChat({ chatId: session.id })
    expect((after.body as { approvals: unknown[]; waitingForApproval: boolean }).approvals).toEqual([])
    expect((after.body as { waitingForApproval: boolean }).waitingForApproval).toBe(false)
    expect((await gateway.readChat({ chatId: 'missing-session' })).status).toBe(404)
  })

  it('keeps pending work only while an unexpired approval or queued work exists', async () => {
    const { store, service, gateway, session } = await setup()
    expect(await gateway.hasPendingWork()).toBe(false)
    const run = await seedRunningRun(store, session.id)
    const requestId = await pauseRequest(service, store, session.id, run, 'tc-work')
    expect(await gateway.hasPendingWork()).toBe(true)
    // A queued send also keeps the app alive with no window.
    expect(await gateway.send({ sessionId: session.id, commandId: randomUUID(), text: 'later' })).toMatchObject({
      status: 'queued',
    })
    expect(await gateway.hasPendingWork()).toBe(true)
    // An expired (not yet answered) request no longer counts; only the queue does.
    await store.updateApprovalRequest!(session.id, requestId, (current) => ({
      ...current,
      expiresAt: Date.now() - 1,
    }))
    expect(await gateway.hasPendingWork()).toBe(true)
    await gateway.clearQueued(session.id)
    expect(await gateway.hasPendingWork()).toBe(false)
  })

  it('exposes the durable session row reads the list and transcript build on', async () => {
    const { store, service, session } = await setup()
    const run = await seedRunningRun(store, session.id)
    await pauseRequest(service, store, session.id, run, 'tc-rows')
    const page = await store.listSessionsMetaPage!(0, 10)
    expect(page.items.map((item) => item.id)).toContain(session.id)
    expect(await store.listSessionFolders!()).toEqual([])
    const control = await store.readSessionGenerationControl!({
      sessionId: session.id,
      activeGenerationMessageIds: [],
    })
    expect(control?.awaitingPauseDecision).toBe(true)
    const transcript = await store.readSessionTranscriptWindow!({ sessionId: session.id, limit: 10, origin: 'tail' })
    expect(transcript?.messages.length).toBeGreaterThan(0)
  })
})
