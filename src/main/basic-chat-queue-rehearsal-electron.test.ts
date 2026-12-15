// Slice 7e pass 4: real-process queue cutover rehearsal. Same pattern as the
// Slice 7d compaction rehearsal and the 7e pass-1 renderer-survival probe:
// isolated Electron profiles, real SQLite session storage, real process kill
// and restart, and (for migration) a real Chromium renderer with localStorage
// driving the actual renderer queue handoff module over real IPC.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const root = resolve(__dirname, '../..')

const PROBE = `
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InferenceScheduler } from './src/shared/inference/local-scheduler'
import { BasicChatRunService } from './src/main/basic-chat-run-service'
import { openBasicChatStorage } from './src/main/basic-chat-session-storage'
import { registerBasicChatRunHandlers } from './src/main/basic-chat-run-ipc'
import { createMessage } from './src/shared/types'
import { getMessageText } from './src/shared/utils/message'
import type { ModelMessage } from 'ai'
import type { ModelStreamPart } from './src/shared/models/types'
import type { Settings } from './src/shared/types'

const role = process.env.LUMINA_PROBE_ROLE ?? ''
const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const selection = { provider: 'probe', modelId: 'probe-model' }
const globalSettings = {
  compactionThreshold: 0.9,
  autoCompaction: true,
  language: 'en',
  defaultChatModel: { provider: 'probe', model: 'probe-model' },
  providers: { probe: { models: [{ modelId: 'probe-model', contextWindow: 100000 }] } },
} as unknown as Settings

const delta = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })

async function waitUntil(check: () => Promise<boolean> | boolean, label: string, timeout = 20000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error('Timed out waiting for ' + label)
}

const makeService = (
  storage: Awaited<ReturnType<typeof openBasicChatStorage>>,
  chatStream: (prompt: ModelMessage[]) => AsyncGenerator<ModelStreamPart>
) =>
  new BasicChatRunService(
    storage,
    new InferenceScheduler(),
    async () => ({ model: { chatStream, paint: async () => [] }, concurrency: 1 }),
    (error) => console.error('DIAG service error: ' + (error instanceof Error ? error.stack ?? error.message : String(error))),
    undefined,
    undefined,
    () => globalSettings
  )

async function main(): Promise<void> {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.on('window-all-closed', () => {})

  if (role === 'crash-enqueue' || role === 'anchor-enqueue') {
    const prefix = role === 'anchor-enqueue' ? 'anchor-' : ''
    const storage = await openBasicChatStorage()
    const never = new Promise<void>(() => {})
    const service = makeService(storage, async function* (prompt) {
      const last = prompt.at(-1)
      const body = typeof last?.content === 'string' ? last.content : ''
      if (body === 'first') {
        yield delta('first partial ')
        await never
        return
      }
      yield delta('reply')
    })
    const session = await service.create(selection)
    writeFileSync(join(profile, prefix + 'session-id'), session.id)
    const first = service.send({ sessionId: session.id, commandId: randomUUID(), text: 'first' })
    void first.catch(() => {})
    await waitUntil(async () => (await service.read(session.id))?.runs[0]?.status === 'running', 'first run running')
    const queuedId = randomUUID()
    const accepted = await service.send({ sessionId: session.id, commandId: queuedId, text: 'second' })
    if (!accepted || !('status' in accepted) || accepted.status !== 'queued') {
      throw new Error('Busy send was not queued')
    }
    const entries = await storage.readQueuedRequests(session.id)
    if (entries.length !== 1 || entries[0]?.id !== queuedId) throw new Error('Queued entry missing before kill')
    writeFileSync(join(profile, prefix + 'queued-id'), queuedId)
    // The outer harness kills this process once the marker exists.
    writeFileSync(join(profile, prefix + 'marker'), 'queued')
    await never
    return
  }

  if (role === 'crash-recover') {
    const storage = await openBasicChatStorage()
    const sessionId = readFileSync(join(profile, 'session-id'), 'utf8')
    // Diagnostic: the probe never calls app.quit(), so a non-exiting role hangs
    // until the execFile timeout. Log what recovery found before deciding.
    console.log('DIAG session=' + sessionId)
    const queuedId = readFileSync(join(profile, 'queued-id'), 'utf8')
    const service = makeService(storage, async function* (prompt) {
      const last = prompt.at(-1)
      const body = typeof last?.content === 'string' ? last.content : ''
      yield delta('reply to ' + body)
    })
    await service.recoverQueuedWork()
    await waitUntil(async () => {
      const read = await storage.read(sessionId)
      const queue = await storage.readQueuedRequests(sessionId)
      const settled =
        read?.session.runs.length === 2 &&
        read.session.runs.every((entry) => entry.status === 'completed' || entry.status === 'interrupted') &&
        queue.length === 0
      if (!settled) {
        console.log(
          'DIAG runs=' +
            JSON.stringify(read?.session.runs.map((entry) => ({ status: entry.status, commandId: entry.commandId }))) +
            ' queue=' +
            JSON.stringify(queue)
        )
      }
      return settled
    }, 'queued delivery after restart')
    const read = await storage.read(sessionId)
    if (!read) throw new Error('Session missing after restart')
    const queuedRun = read.session.runs.find((entry) => entry.commandId === queuedId)
    if (!queuedRun) throw new Error('Persisted run is missing its queued commandId')
    if (queuedRun.status !== 'completed') throw new Error('Queued run did not complete: ' + queuedRun.status)
    // Verify against main-host's actual persisted shape (one admit writes user
    // and reply together; resume keys on run.commandId), not the renderer's
    // tail/orphan heuristic.
    const userTexts = read.messages
      .filter((message) => message.role === 'user')
      .map((message) => getMessageText(message))
      .filter((value) => value.length > 0)
    if (userTexts.length !== 2) throw new Error('Expected two user rows, got ' + JSON.stringify(userTexts))
    if (userTexts.filter((value) => value === 'second').length !== 1) {
      throw new Error('Queued message delivered a wrong number of times: ' + JSON.stringify(userTexts))
    }
    if (getMessageText(queuedRun.user) !== 'second') throw new Error('Queued run user text mismatch')
    if (read.session.runs.filter((entry) => entry.commandId === queuedId).length !== 1) {
      throw new Error('Duplicate admitted run for the queued commandId')
    }
    if ((await storage.readQueuedRequests(sessionId)).length !== 0) throw new Error('Queue did not clear')
    console.log('VERIFIED_CRASH_DELIVERY_ONCE')
    app.quit()
    return
  }

  if (role === 'anchor-recover') {
    const storage = await openBasicChatStorage()
    const sessionId = readFileSync(join(profile, 'anchor-session-id'), 'utf8')
    const queuedId = readFileSync(join(profile, 'anchor-queued-id'), 'utf8')
    const entries = await storage.readQueuedRequests(sessionId)
    const entry = entries.find((candidate) => candidate.id === queuedId)
    if (!entry || entry.kind !== 'message') throw new Error('Anchor rehearsal queued entry missing')
    // Simulate a fork/thread switch between enqueue and delivery: the queued
    // anchor no longer exists on the durable active path after restart.
    const missingAnchor = randomUUID()
    await storage.removeQueuedRequest(sessionId, queuedId)
    await storage.queueRequest(sessionId, { ...entry, conversationAnchorId: missingAnchor })
    let delivered = 0
    const service = makeService(storage, async function* () {
      delivered += 1
      yield delta('must not deliver')
    })
    await service.recoverQueuedWork()
    await waitUntil(async () => (await service.readQueue(sessionId)).pausedReason === 'conversation-changed', 'conversation-changed pause')
    const state = await service.readQueue(sessionId)
    if (state.entries.length !== 1 || state.entries[0]?.id !== queuedId) {
      throw new Error('Paused entry was not preserved: ' + JSON.stringify(state.entries))
    }
    const remaining = state.entries[0]
    if (!remaining || !('conversationAnchorId' in remaining) || remaining.conversationAnchorId !== missingAnchor) {
      throw new Error('Anchor was not preserved on the paused entry')
    }
    if (delivered !== 0) throw new Error('Misdelivered a conversation-anchored item')
    const read = await storage.read(sessionId)
    if (!read) throw new Error('Session missing after restart')
    if (read.messages.some((message) => message.role === 'user' && getMessageText(message) === 'second')) {
      throw new Error('Conversation-changed item was written into the transcript')
    }
    if (read.session.runs.length !== 1) throw new Error('Unexpected run admitted after anchor mismatch')
    console.log('VERIFIED_ANCHOR_PAUSED')
    app.quit()
    return
  }

  if (role === 'steer-crash') {
    const storage = await openBasicChatStorage()
    const gate = () => {
      let release!: () => void
      const promise = new Promise<void>((done) => {
        release = done
      })
      return { promise, release }
    }
    const gate1 = gate()
    const gate2 = gate()
    const prompts: ModelMessage[][] = []
    const service = makeService(storage, async function* (prompt) {
      const index = prompts.length
      prompts.push(prompt)
      if (index === 0) {
        yield delta('seg1 ')
        await gate1.promise
        yield delta('seg1b ')
        return
      }
      if (index === 1) {
        yield delta('seg2 ')
        await gate2.promise
        yield delta('seg2b ')
        return
      }
      yield delta('would finish')
    })
    const session = await service.create(selection)
    await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'first' })
    // The generating reply is not on the context path mid-turn; the durable
    // checkpoint lands on the run's reply row, so watch that projection.
    await waitUntil(async () => {
      const read = await storage.read(session.id)
      return Boolean(read?.session.runs[0] && getMessageText(read.session.runs[0].reply).includes('seg1 '))
    }, 'first segment output')
    const steerOne = randomUUID()
    const steerTwo = randomUUID()
    await service.send({ sessionId: session.id, commandId: steerOne, text: 'steer one' })
    await service.send({ sessionId: session.id, commandId: steerTwo, text: 'steer two' })
    if (!(await service.requestSteer({ sessionId: session.id, entryId: steerOne }))) throw new Error('steer one not requested')
    gate1.release()
    await waitUntil(async () => {
      const read = await storage.read(session.id)
      return Boolean(read?.session.runs[0] && getMessageText(read.session.runs[0].reply).includes('seg2 '))
    }, 'continuation segment output')
    if (!(await service.requestSteer({ sessionId: session.id, entryId: steerTwo }))) throw new Error('steer two not requested')
    const entries = await storage.readQueuedRequests(session.id)
    if (!entries.some((entry) => entry.id === steerTwo && entry.kind === 'message' && entry.steerRequested === true)) {
      throw new Error('steer two was not durably flagged')
    }
    if (entries.some((entry) => entry.id === steerOne)) throw new Error('steer one was not consumed')
    const read = await storage.read(session.id)
    if (!read?.messages.some((message) => message.role === 'user' && message.steered === true && getMessageText(message) === 'steer one')) {
      throw new Error('steer one was not persisted as a steered message')
    }
    writeFileSync(join(profile, 'steer-state.json'), JSON.stringify({ sessionId: session.id, steerOne, steerTwo }))
    // The outer harness kills this process once the marker exists, mid-sequence
    // between the persisted first steer and the pending second steer.
    writeFileSync(join(profile, 'steer-marker'), 'mid-sequence')
    await new Promise<void>(() => {})
    return
  }

  if (role === 'steer-recover') {
    const storage = await openBasicChatStorage()
    const state = JSON.parse(readFileSync(join(profile, 'steer-state.json'), 'utf8')) as {
      sessionId: string
      steerOne: string
      steerTwo: string
    }
    const service = makeService(storage, async function* () {
      yield delta('reply after restart')
    })
    await service.recoverQueuedWork()
    await waitUntil(async () => {
      const read = await storage.read(state.sessionId)
      const queue = await storage.readQueuedRequests(state.sessionId)
      return queue.length === 0 && Boolean(read) && read!.session.runs.length === 2 && read!.session.runs.every((entry) => entry.status !== 'running')
    }, 'steer restart recovery')
    const read = await storage.read(state.sessionId)
    if (!read) throw new Error('Session missing after steer restart')
    const users = read.messages
      .filter((message) => message.role === 'user')
      .map((message) => ({ text: getMessageText(message), steered: message.steered === true }))
    const count = (value: string) => users.filter((user) => user.text === value).length
    if (count('first') !== 1) throw new Error('First message duplicated or dropped: ' + JSON.stringify(users))
    if (count('steer one') !== 1) throw new Error('Persisted steer one duplicated or dropped: ' + JSON.stringify(users))
    if (count('steer two') !== 1) throw new Error('Pending steer two duplicated or dropped: ' + JSON.stringify(users))
    if (users.find((user) => user.text === 'steer one')?.steered !== true) {
      throw new Error('Persisted steer lost its steered marker')
    }
    const assistants = read.messages.filter((message) => message.role === 'assistant').map((message) => getMessageText(message))
    if (!assistants.some((value) => value.startsWith('seg1'))) throw new Error('First persisted segment lost')
    if (!assistants.some((value) => value.startsWith('seg2'))) throw new Error('Interrupted continuation segment lost')
    if (!assistants.some((value) => value.includes('reply after restart'))) throw new Error('Pending steer never delivered')
    if (read.session.runs.filter((entry) => entry.commandId === state.steerTwo).length !== 1) {
      throw new Error('Steer two run missing after restart')
    }
    console.log('VERIFIED_STEER_RESTART')
    app.quit()
    return
  }

  if (role === 'migrate') {
    const storage = await openBasicChatStorage()
    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const sessionOther = randomUUID()
    for (const id of [sessionA, sessionB, sessionOther]) {
      await storage.create({ id, selection: { provider: 'openai', modelId: 'probe-model' }, runs: [] })
    }
    const seeded = await storage.read(sessionA)
    if (!seeded || seeded.revision === null) throw new Error('Could not read seeded session revision')
    await storage.admit(
      sessionA,
      {
        id: randomUUID(),
        commandId: randomUUID(),
        status: 'completed',
        user: createMessage('user', 'seed question'),
        reply: { ...createMessage('assistant', 'seed reply'), finishReason: 'stop' },
      },
      seeded.revision
    )
    const afterSeed = await storage.read(sessionA)
    const anchorId = afterSeed?.messages.at(-1)?.id
    if (!anchorId) throw new Error('Missing seed anchor')
    const m1 = randomUUID()
    const imageId = randomUUID()
    const m2 = randomUUID()
    const compactionId = randomUUID()
    const otherMessageId = randomUUID()
    const missingAnchor = randomUUID()
    const persistedPayload = {
      queues: {
        [sessionA]: [
          {
            kind: 'message',
            id: m1,
            createdAt: 111,
            conversationAnchorId: anchorId,
            inFlight: true,
            steerRequested: true,
            message: { id: m1, role: 'user', contentParts: [{ type: 'text', text: 'migrated hello' }] },
          },
          {
            kind: 'message',
            id: imageId,
            createdAt: 112,
            conversationAnchorId: anchorId,
            message: {
              id: imageId,
              role: 'user',
              contentParts: [{ type: 'text', text: 'look' }, { type: 'image', storageKey: 'img-key' }],
            },
          },
          {
            kind: 'message',
            id: m2,
            createdAt: 113,
            conversationAnchorId: missingAnchor,
            inFlight: true,
            steerRequested: true,
            message: { id: m2, role: 'user', contentParts: [{ type: 'text', text: 'migrated second' }] },
          },
        ],
        [sessionB]: [
          {
            kind: 'compaction',
            id: compactionId,
            createdAt: 114,
            prompt: 'Keep exact paths.',
            force: true,
            conversationAnchorId: anchorId,
            inFlight: true,
          },
        ],
        [sessionOther]: [
          {
            kind: 'message',
            id: otherMessageId,
            createdAt: 'not-a-number',
            conversationAnchorId: anchorId,
            message: { id: otherMessageId, role: 'user', contentParts: [{ type: 'text', text: 'other' }] },
          },
        ],
      },
      paused: {},
    }

    // Local OpenAI-compatible server stands in for the provider endpoint.
    let serverPort = 0
    const modelServer: Server = await new Promise((resolveServer) => {
      const instance = createServer((request, response) => {
        if (!request.url || !request.url.startsWith('/v1')) {
          response.writeHead(404)
          response.end()
          return
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunks = [
          { delta: { role: 'assistant', content: 'migrated ' }, finish: null },
          { delta: { content: 'reply' }, finish: null },
          { delta: {}, finish: 'stop' },
        ]
        for (const chunk of chunks) {
          response.write(
            'data: ' +
              JSON.stringify({
                id: 'probe-chunk',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'probe-model',
                choices: [{ index: 0, delta: chunk.delta, finish_reason: chunk.finish }],
              }) +
              '\\n\\n'
          )
        }
        response.write('data: [DONE]\\n\\n')
        response.end()
      })
      instance.listen(0, '127.0.0.1', () => {
        const address = instance.address()
        if (address && typeof address === 'object') serverPort = address.port
        resolveServer(instance)
      })
    })
    writeFileSync(
      join(profile, 'config.json'),
      JSON.stringify({
        configVersion: 10,
        settings: {
          language: 'en',
          providers: {
            openai: { apiKey: 'probe-key', apiHost: 'http://127.0.0.1:' + serverPort + '/v1' },
          },
        },
      })
    )

    const bundle = readFileSync(process.env.LUMINA_QUEUE_RENDERER_BUNDLE!, 'utf8')
    const html =
      '<!doctype html><html><body><script>localStorage.setItem(' +
      JSON.stringify('chatbox-message-queue-state') +
      ',' +
      JSON.stringify(JSON.stringify(persistedPayload)) +
      ')</script><script src="/probe-bundle.js"></script></body></html>'
    let pagePort = 0
    const pageServer: Server = await new Promise((resolveServer) => {
      const instance = createServer((request, response) => {
        if (request.url === '/probe-bundle.js') {
          response.writeHead(200, { 'content-type': 'application/javascript' })
          response.end(bundle)
          return
        }
        if (request.url === '/') {
          response.writeHead(200, { 'content-type': 'text/html' })
          response.end(html)
          return
        }
        response.writeHead(404)
        response.end()
      })
      instance.listen(0, '127.0.0.1', () => {
        const address = instance.address()
        if (address && typeof address === 'object') pagePort = address.port
        resolveServer(instance)
      })
    })
    writeFileSync(
      join(profile, 'preload.cjs'),
      "const { contextBridge, ipcRenderer } = require('electron')\\n" +
        "contextBridge.exposeInMainWorld('electronAPI', { mainInferenceScheduling: true, invoke: (channel, payload) => ipcRenderer.invoke(channel, payload) })\\n"
    )
    let owner: BrowserWindow | undefined
    registerBasicChatRunHandlers(() => owner?.webContents as never, async () => storage)
    owner = new BrowserWindow({
      show: false,
      webPreferences: { preload: join(profile, 'preload.cjs') },
    })
    const web = owner.webContents
    await owner.loadURL('http://127.0.0.1:' + pagePort + '/')
    await waitUntil(async () => (await web.executeJavaScript('typeof window.__queueProbe')) === 'object', 'renderer bundle loaded')

    const reports = (await web.executeJavaScript('window.__queueProbe.migratePersistedQueueToMainHost()')) as {
      sessionId: string
      migrated: string[]
      dropped: { id: string; reason: string }[]
      failed?: string
    }[]
    const reportA = reports.find((report) => report.sessionId === sessionA)
    if (!reportA || reportA.failed) throw new Error('Session A migration failed: ' + JSON.stringify(reportA))
    if (JSON.stringify(reportA.migrated) !== JSON.stringify([m1, m2])) {
      throw new Error('Session A migrated ids mismatch: ' + JSON.stringify(reportA))
    }
    if (
      reportA.dropped.length !== 1 ||
      reportA.dropped[0]?.id !== imageId ||
      !String(reportA.dropped[0]?.reason).includes('image')
    ) {
      throw new Error('Session A drop report mismatch: ' + JSON.stringify(reportA.dropped))
    }
    const reportB = reports.find((report) => report.sessionId === sessionB)
    if (!reportB || reportB.failed || JSON.stringify(reportB.migrated) !== JSON.stringify([compactionId])) {
      throw new Error('Session B compaction migration mismatch: ' + JSON.stringify(reportB))
    }
    const reportOther = reports.find((report) => report.sessionId === sessionOther)
    if (!reportOther?.failed) throw new Error('Failed session was not reported as failed: ' + JSON.stringify(reportOther))

    // The failed session never reached the main-host queue; its renderer copy is
    // resumed-drained (delivered immediately), so the persisted map may be gone
    // entirely. Migrated sessions must leave no persisted entry either way.
    if ((await storage.readQueuedRequests(sessionOther)).length !== 0) {
      throw new Error('Failed session was migrated to the main host anyway')
    }
    const persistedRaw = (await web.executeJavaScript('window.localStorage.getItem("chatbox-message-queue-state")')) as string | null
    const persisted = persistedRaw ? (JSON.parse(persistedRaw) as { queues: Record<string, unknown[]>; paused?: Record<string, unknown> }) : null
    if (persisted && (sessionA in persisted.queues || sessionB in persisted.queues)) {
      throw new Error('Migrated session entry remained')
    }

    // The migrated valid-anchor message delivers exactly once, with its
    // preserved id as the admitted run's commandId.
    await waitUntil(async () => {
      const read = await storage.read(sessionA)
      return Boolean(read?.session.runs.some((run) => run.commandId === m1 && run.status === 'completed'))
    }, 'migrated message delivery')
    await waitUntil(async () => {
      const state = await web.executeJavaScript(
        'window.electronAPI.invoke("basic-chat:read-queue", ' + JSON.stringify(sessionA) + ')'
      )
      return state.pausedReason === 'conversation-changed' && state.entries.length === 1
    }, 'migrated anchor pause')
    const stateA = (await web.executeJavaScript(
      'window.electronAPI.invoke("basic-chat:read-queue", ' + JSON.stringify(sessionA) + ')'
    )) as { entries: Record<string, unknown>[]; pausedReason?: string }
    const readA = await storage.read(sessionA)
    if (!readA) throw new Error('Session A missing after delivery')
    const migratedUsers = readA.messages.filter(
      (message) => message.role === 'user' && getMessageText(message) === 'migrated hello'
    )
    if (migratedUsers.length !== 1) throw new Error('Migrated message delivered ' + migratedUsers.length + ' times')
    if (!readA.session.runs.some((run) => run.commandId === m1)) {
      throw new Error('Message id was not preserved as commandId: ' + JSON.stringify(readA.session.runs.map((r) => r.commandId)) + ' expected ' + m1)
    }
    const entryA = stateA.entries[0]
    if (!entryA) throw new Error('Paused migrated entry missing')
    if (entryA.id !== m2 || entryA.kind !== 'message' || entryA.commandId !== m2 || entryA.text !== 'migrated second') {
      throw new Error('Migrated entry fields changed: ' + JSON.stringify(entryA))
    }
    if (entryA.conversationAnchorId !== missingAnchor) throw new Error('Migrated anchor was not preserved')
    if (entryA.inFlight !== undefined || entryA.steerRequested !== undefined) {
      throw new Error('Stale inFlight/steerRequested carried across migration: ' + JSON.stringify(entryA))
    }
    const queueB = await storage.readQueuedRequests(sessionB)
    if (queueB.length !== 1 || queueB[0]?.kind !== 'compaction' || queueB[0]?.id !== compactionId) {
      throw new Error('Migrated compaction missing: ' + JSON.stringify(queueB))
    }
    const compactionEntry = queueB[0]
    if (
      compactionEntry.kind !== 'compaction' ||
      compactionEntry.prompt !== 'Keep exact paths.' ||
      compactionEntry.force !== true ||
      compactionEntry.createdAt !== 114 ||
      compactionEntry.conversationAnchorId !== anchorId ||
      'inFlight' in compactionEntry
    ) {
      throw new Error('Migrated compaction fields changed: ' + JSON.stringify(compactionEntry))
    }

    // After handoff the renderer stops independently draining that session.
    const drainCalls = await web.executeJavaScript(
      '(async () => {' +
        'const q = window.__queueProbe;' +
        'const sid = ' +
        JSON.stringify(sessionA) +
        ';' +
        'q.messageQueueStore.setState((state) => ({ queues: { ...state.queues, [sid]: [{ kind: "message", id: "stray", createdAt: 1, conversationAnchorId: ' +
        JSON.stringify(anchorId) +
        ', message: { id: "stray", role: "user", contentParts: [{ type: "text", text: "stray" }] } }] } }));' +
        'await q.flushMessageQueueForTests();' +
        'await new Promise((r) => setTimeout(r, 50));' +
        'return typeof globalThis.__drainCalls === "number" ? globalThis.__drainCalls : 0' +
        '})()'
    )
    if (drainCalls !== 0) throw new Error('Renderer independently drained a handed-off session')
    owner.destroy()
    owner = undefined
    pageServer.close()
    modelServer.close()
    console.log('VERIFIED_MIGRATION_E2E')
    app.quit()
    return
  }

  throw new Error('Unknown probe role ' + role)
}

app.whenReady().then(main).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  app.exit(1)
})
`

const RENDERER_PROBE = `
import { messageQueueStore, flushMessageQueueForTests } from './src/renderer/stores/session/message-queue'
import { migratePersistedQueueToMainHost } from './src/renderer/stores/session/message-queue-migration'

;(globalThis as unknown as { __queueProbe: unknown }).__queueProbe = {
  messageQueueStore,
  flushMessageQueueForTests,
  migratePersistedQueueToMainHost,
}
`

const rendererStubs: Record<string, string> = {
  'renderer-application': `
    export const rendererApplication = {
      sessions: {
        readSessionConversationState: async () => null,
        readSessionGenerationControl: async () => null,
      },
      generationRuntime: { getActiveMessageIds: () => new Set() },
    }
  `,
  'lib-utils': `
    export const getLogger = () => ({
      error: (...args: unknown[]) => console.warn(...args),
      warn: (...args: unknown[]) => console.warn(...args),
      info: (...args: unknown[]) => console.warn(...args),
      log: (...args: unknown[]) => console.warn(...args),
    })
  `,
  'context-management': `
    export const isCompactionInProgress = () => false
    export const runCompactionWithUIState = async () => ({ status: 'skipped', reason: 'none' })
  `,
  'core-generation': `
    export const withSessionGenerationLock = async (_sessionId: string, fn: () => Promise<unknown>) => fn()
  `,
  messages: `
    export const submitNewUserMessageUnlocked = async () => {
      globalThis.__drainCalls = (globalThis.__drainCalls ?? 0) + 1
    }
    export const insertMessage = async () => {}
    export const modifyMessage = async () => {}
    export const attachLargeFileRagMetadata = async (_sessionId: string, message: unknown) => message
  `,
  generation: `
    export const _generateWithoutSessionLock = async () => {
      globalThis.__drainCalls = (globalThis.__drainCalls ?? 0) + 1
    }
  `,
}

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'rehearses queue migration and crash/restart acceptance in real electron processes',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lumina-queue-rehearsal-'))
    const entry = join(directory, 'rehearsal-probe.cjs')
    const rendererBundle = join(directory, 'renderer-probe.js')
    try {
      await build({
        stdin: { resolveDir: root, loader: 'ts', contents: PROBE },
        outfile: entry,
        tsconfig: join(root, 'tsconfig.json'),
        bundle: true,
        platform: 'node',
        // Vite defaults plus `.cjs`, matching vitest.config.ts and electron-vite
        // (vendored modules such as src/main/mcp/shell-env.cjs are imported extensionless).
        resolveExtensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
        // libsql's native binding is a .node package that esbuild cannot inline;
        // bundling it yields "databaseOpen is not a function" at runtime.
        external: ['electron', 'libsql'],
        logLevel: 'silent',
      })
      await build({
        stdin: { resolveDir: root, loader: 'ts', contents: RENDERER_PROBE },
        outfile: rendererBundle,
        tsconfig: join(root, 'tsconfig.json'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        logLevel: 'silent',
        plugins: [
          {
            name: 'renderer-probe-stubs',
            setup(builder) {
              const routes: [RegExp, string][] = [
                [/^@\/app\/renderer-application$/, 'renderer-application'],
                [/^@\/lib\/utils$/, 'lib-utils'],
                [/^@\/packages\/context-management$/, 'context-management'],
                [/^@chatbox\/core\/generation$/, 'core-generation'],
                [/^\.\/messages$/, 'messages'],
                [/^\.\/generation$/, 'generation'],
              ]
              for (const [filter, key] of routes) {
                builder.onResolve({ filter }, (args) => {
                  if (/^\.\//.test(args.path) && !/session/.test(args.importer)) return undefined
                  return { path: key, namespace: 'stub' }
                })
              }
              builder.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
                contents: rendererStubs[args.path] ?? 'export {}',
                loader: 'ts',
              }))
            },
          },
        ],
      })
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'lumina-queue-rehearsal', main: 'rehearsal-probe.cjs' }))
      // The external libsql binding must resolve from the app root, not the temp profile.
      await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'junction')
      const electron: unknown = require('electron')
      if (typeof electron !== 'string') throw new Error('Could not resolve the Electron executable.')
      const env = {
        ...process.env,
        LUMINA_MAIN_BASIC_CHAT: '1',
        LUMINA_QUEUE_RENDERER_BUNDLE: rendererBundle,
        // The legacy migration reader loads the built renderer html; dev builds
        // have no out/renderer, so point at the production build in the repo.
        LUMINA_LEGACY_RENDERER_HTML: join(root, 'release/app/dist/renderer/index.html'),
        LUMINA_LEGACY_PRELOAD: join(root, 'out/preload/index.js'),
      }
      delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
      const launch = (profileDir: string, role: string) =>
        run(electron, ['--disable-gpu', `--user-data-dir=${profileDir}`, directory], {
          env: { ...env, LUMINA_BASIC_CHAT_PROBE_PROFILE: profileDir, LUMINA_PROBE_ROLE: role },
          timeout: 60_000,
          windowsHide: true,
        })
      const profileFor = async (name: string) => {
        const dir = join(directory, name)
        await mkdir(dir, { recursive: true })
        return dir
      }
      // 1. Crash before delivery: kill a busy session with a queued message, restart, deliver once.
      const crashProfile = await profileFor('crash')
      const crashChild = spawn(electron, ['--disable-gpu', `--user-data-dir=${crashProfile}`, directory], {
        env: { ...env, LUMINA_BASIC_CHAT_PROBE_PROFILE: crashProfile, LUMINA_PROBE_ROLE: 'crash-enqueue' },
        windowsHide: true,
      })
      const crashLog: string[] = []
      crashChild.stdout?.on('data', (chunk: Buffer) => crashLog.push(chunk.toString()))
      crashChild.stderr?.on('data', (chunk: Buffer) => crashLog.push(chunk.toString()))
      const deadline1 = Date.now() + 25_000
      while (Date.now() < deadline1 && !existsSync(join(crashProfile, 'marker'))) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      }
      if (!existsSync(join(crashProfile, 'marker'))) throw new Error('Crash child never queued the message: ' + crashLog.join(''))
      crashChild.kill()
      await new Promise((resolveWait) => crashChild.once('exit', resolveWait))
      const recovered = await launch(crashProfile, 'crash-recover')
      expect(recovered.stdout).toContain('VERIFIED_CRASH_DELIVERY_ONCE')

      // 2. Multi-step steer sequence, killed mid-sequence: no duplicate/dropped persisted message.
      const steerProfile = await profileFor('steer')
      const steerChild = spawn(electron, ['--disable-gpu', `--user-data-dir=${steerProfile}`, directory], {
        env: { ...env, LUMINA_BASIC_CHAT_PROBE_PROFILE: steerProfile, LUMINA_PROBE_ROLE: 'steer-crash' },
        windowsHide: true,
      })
      const steerLog: string[] = []
      steerChild.stdout?.on('data', (chunk: Buffer) => steerLog.push(chunk.toString()))
      steerChild.stderr?.on('data', (chunk: Buffer) => steerLog.push(chunk.toString()))
      steerChild.on('exit', (code, signal) => steerLog.push(`exit code=${code} signal=${signal}`))
      const deadline2 = Date.now() + 25_000
      while (Date.now() < deadline2 && !existsSync(join(steerProfile, 'steer-marker'))) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      }
      if (!existsSync(join(steerProfile, 'steer-marker'))) throw new Error('Steer child never reached mid-sequence: ' + steerLog.join(''))
      steerChild.kill()
      await new Promise((resolveWait) => steerChild.once('exit', resolveWait))
      const steerRecovered = await launch(steerProfile, 'steer-recover')
      expect(steerRecovered.stdout).toContain('VERIFIED_STEER_RESTART')

      // 3. Conversation-anchor mismatch after a restart pauses with conversation-changed.
      const anchorProfile = await profileFor('anchor')
      const anchorChild = spawn(electron, ['--disable-gpu', `--user-data-dir=${anchorProfile}`, directory], {
        env: { ...env, LUMINA_BASIC_CHAT_PROBE_PROFILE: anchorProfile, LUMINA_PROBE_ROLE: 'anchor-enqueue' },
        windowsHide: true,
      })
      const anchorLog: string[] = []
      anchorChild.stdout?.on('data', (chunk: Buffer) => anchorLog.push(chunk.toString()))
      anchorChild.stderr?.on('data', (chunk: Buffer) => anchorLog.push(chunk.toString()))
      const deadline3 = Date.now() + 25_000
      while (Date.now() < deadline3 && !existsSync(join(anchorProfile, 'anchor-marker'))) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      }
      if (!existsSync(join(anchorProfile, 'anchor-marker'))) throw new Error('Anchor child never queued the message: ' + anchorLog.join(''))
      anchorChild.kill()
      await new Promise((resolveWait) => anchorChild.once('exit', resolveWait))
      const anchorRecovered = await launch(anchorProfile, 'anchor-recover')
      expect(anchorRecovered.stdout).toContain('VERIFIED_ANCHOR_PAUSED')

      // 4. Real renderer localStorage queue migrates per session at first activation.
      const migrateProfile = await profileFor('migrate')
      const migrated = await launch(migrateProfile, 'migrate')
      expect(migrated.stdout).toContain('VERIFIED_MIGRATION_E2E')
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    }
  },
  240_000
)
