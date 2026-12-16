// Slice 7j pass 5: isolated Electron acceptance rehearsal for the Slice 7
// client boundary. Real Electron, real SQLite session storage, real main-frame
// IPC, the real local HTTP API (desktop dispatch cutover), a local
// OpenAI-compatible provider and a real WebSocket subscriber. The desktop
// window is destroyed mid-approval; the request is then read and answered from
// a non-window HTTP client, which must execute the reviewed command exactly
// once and return a conflict to a second answer; a late-connecting subscriber
// resyncs from durable state.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const root = resolve(__dirname, '../..')

const COMMAND = 'Add-Content -Path marker.txt -Value run'

const PROBE = `
import { app, BrowserWindow } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import WebSocket from 'ws'

const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const workspace = process.env.LUMINA_PROBE_WORKSPACE!
const providerUrl = process.env.LUMINA_PROBE_PROVIDER_URL!
const approvalMinutes = Number(process.env.LUMINA_PROBE_APPROVAL_MINUTES ?? '5')
const command = process.env.LUMINA_PROBE_COMMAND ?? 'Add-Content -Path marker.txt -Value run'

async function waitUntil(check: () => Promise<boolean> | boolean, label: string, timeout = 30000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (await check()) return
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error('Timed out waiting for ' + label)
}

function pickPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer()
    server.on('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

async function main(): Promise<void> {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  writeFileSync(
    join(profile, 'config.json'),
    JSON.stringify({
      configVersion: 10,
      settings: {
        language: 'en',
        runBudgets: { approvalMinutes },
        providers: { openai: { apiKey: 'sentinel-probe-key', apiHost: providerUrl } },
      },
    })
  )
  writeFileSync(
    join(profile, 'probe-preload.cjs'),
    "const { contextBridge, ipcRenderer } = require('electron')\\n" +
      "contextBridge.exposeInMainWorld('probeInvoke', (channel, payload) => ipcRenderer.invoke(channel, payload))\\n"
  )
  await app.whenReady()

  const { openBasicChatStorage } = await import('./src/main/basic-chat-session-storage')
  const { registerBasicChatRunHandlers } = await import('./src/main/basic-chat-run-ipc')
  const { hasMainBasicChatGateway, mainBasicChatHasPendingWork } = await import('./src/main/basic-chat-run-gateway')
  const { registerLocalChatApi } = await import('./src/main/local-chat-api/desktop')

  const storage = await openBasicChatStorage()
  let owner: BrowserWindow | undefined
  const hasActiveRuns = registerBasicChatRunHandlers(
    () => owner?.webContents,
    async () => storage
  )

  // Mirror the production window-all-closed keep-alive (Slice 7j): durable
  // pending work keeps the app (and the HTTP server) alive with no window.
  let keptAlive: boolean | undefined
  let closedFired = false
  app.on('window-all-closed', () => {
    closedFired = true
    if (hasActiveRuns()) return
    if (!hasMainBasicChatGateway()) {
      app.quit()
      return
    }
    void mainBasicChatHasPendingWork().then((pending) => {
      keptAlive = pending
      if (!pending) app.quit()
    })
  })

  const port = await pickPort()
  const token = randomBytes(32).toString('hex')
  process.env.WAO_API_ENABLED = '1'
  process.env.WAO_API_PORT = String(port)
  process.env.WAO_API_TOKEN = token
  const startLocalApi = registerLocalChatApi(() => owner ?? null)

  const openWindow = async (): Promise<BrowserWindow> => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { preload: join(profile, 'probe-preload.cjs') },
    })
    await win.loadURL('about:blank')
    owner = win
    return win
  }
  const call = (win: BrowserWindow, channel: string, payload: unknown) =>
    win.webContents.executeJavaScript(
      '(async () => await window.probeInvoke(' + JSON.stringify(channel) + ', ' + JSON.stringify(payload) + '))()'
    ) as Promise<any>
  const api = (method: string, path: string, body?: unknown) =>
    new Promise<{ status: number; body: any }>((resolveApi, rejectApi) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            Authorization: 'Bearer ' + token,
            ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          },
        },
        (res) => {
          let text = ''
          res.on('data', (chunk: Buffer) => (text += chunk.toString()))
          res.on('end', () => {
            try {
              resolveApi({ status: res.statusCode ?? 0, body: JSON.parse(text) })
            } catch {
              resolveApi({ status: res.statusCode ?? 0, body: text })
            }
          })
        }
      )
      req.on('error', rejectApi)
      if (data) req.write(data)
      req.end()
    })
  const markerCount = () => {
    const file = join(workspace, 'marker.txt')
    if (!existsSync(file)) return 0
    return readFileSync(file, 'utf8').split(/\\r?\\n/).filter((line) => line.trim().length > 0).length
  }
  const readRequests = (sessionId: string) => storage.readApprovalRequests!(sessionId)
  const findRun = async (sessionId: string) => (await storage.read(sessionId))?.session.runs[0]

  const win = await openWindow()
  const state = await startLocalApi()
  if (!state || state.error) throw new Error('Local API did not start: ' + JSON.stringify(state))

  const session = (await call(win, 'basic-chat:create', { provider: 'openai', modelId: 'probe-model' })) as {
    id: string
  }
  const sessionId = session.id
  const updated = await storage.updateSessionSettings(
    sessionId,
    {
      agentMode: { value: 'on', locked: false, lockReason: null },
      commandApprovalMode: 'smart',
      workingDirectories: [workspace],
    },
    null
  )
  if (!updated) throw new Error('Could not update the session settings')
  const sent = await call(win, 'basic-chat:send', {
    sessionId,
    commandId: randomUUID(),
    text: 'Run the fixture command.',
  })
  if (!sent || typeof sent !== 'object' || !('id' in sent)) {
    throw new Error('Send was not admitted: ' + JSON.stringify(sent))
  }
  await waitUntil(
    async () => (await readRequests(sessionId)).some((request) => request.status === 'pending'),
    'pending approval'
  )
  const pending = (await readRequests(sessionId)).find((candidate) => candidate.status === 'pending')!
  if (pending.uiPayload.type !== 'user_exec_approval' || pending.uiPayload.command !== command) {
    throw new Error('Unexpected approval payload: ' + JSON.stringify(pending.uiPayload))
  }
  if (approvalMinutes === 5 && pending.createdAt <= 0) throw new Error('Approval has no creation stamp')
  if (markerCount() !== 0) throw new Error('Pending approval already wrote the marker')

  // Destroy the desktop window mid-approval. The app must stay alive because
  // the durable pending request is pending work.
  win.destroy()
  owner = undefined
  await waitUntil(() => closedFired, 'window-all-closed')
  await waitUntil(() => keptAlive !== undefined, 'pending-work keep-alive decision')
  if (keptAlive !== true) throw new Error('App did not stay alive with a pending approval')
  await new Promise((resolveWait) => setTimeout(resolveWait, 300))

  // Non-window HTTP client: read the pending request from durable state.
  const listed = await api('GET', '/api/chats/' + encodeURIComponent(sessionId) + '/approvals')
  if (listed.status !== 200) throw new Error('Approval read failed: ' + JSON.stringify(listed))
  const pendingRead = (listed.body.approvals ?? []).find((request: any) => request.requestId === pending.requestId)
  if (!pendingRead || pendingRead.status !== 'pending') {
    throw new Error('Pending approval not visible over HTTP with no window: ' + JSON.stringify(listed.body))
  }

  // A late-connecting subscriber gets the current state by resync: its sinceSeq
  // is unknown to this hub, so the server replies resync and a fresh snapshot
  // whose read body carries the pending request.
  const resynced = await new Promise<boolean>((resolveWs, rejectWs) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/events', ['wao-api', token])
    let sawResync = false
    const timer = setTimeout(() => {
      ws.close()
      rejectWs(new Error('Timed out waiting for resync snapshot'))
    }, 15000)
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', chatId: sessionId, view: 'web', sinceSeq: 999999 }))
    })
    ws.on('message', (data: Buffer) => {
      let frame: any
      try {
        frame = JSON.parse(String(data))
      } catch {
        return
      }
      if (frame.type === 'events.resync') sawResync = true
      if (
        frame.type === 'chat.snapshot' &&
        frame.status === 200 &&
        frame.chat &&
        frame.chat.id === sessionId &&
        Array.isArray(frame.chat.approvals) &&
        frame.chat.approvals.some((request: any) => request.requestId === pending.requestId)
      ) {
        clearTimeout(timer)
        ws.close()
        resolveWs(sawResync)
      }
    })
    ws.on('error', rejectWs)
  })
  if (!resynced) throw new Error('Late subscriber did not receive an events.resync')

  // Answer from the non-window client: executes once, records the HTTP client.
  const approved = await api(
    'POST',
    '/api/chats/' + encodeURIComponent(sessionId) + '/approvals/' + encodeURIComponent(pending.requestId),
    { decision: 'approve' }
  )
  if (approved.status !== 200 || approved.body.status !== 'approved') {
    throw new Error('HTTP approve failed: ' + JSON.stringify(approved))
  }
  if (approved.body.request?.answeredBy !== 'http-token') {
    throw new Error('HTTP answer recorded the wrong client: ' + JSON.stringify(approved.body.request))
  }

  // A second answer returns conflict and never executes again.
  const conflict = await api(
    'POST',
    '/api/chats/' + encodeURIComponent(sessionId) + '/approvals/' + encodeURIComponent(pending.requestId),
    { decision: 'deny' }
  )
  if (conflict.status !== 409 || conflict.body.status !== 'conflict') {
    throw new Error('Second HTTP answer was not a conflict: ' + JSON.stringify(conflict))
  }

  await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'approved turn completion')
  if (markerCount() !== 1) throw new Error('Marker count after the approval was ' + markerCount())
  await waitUntil(async () => (await storage.readApprovalRequests!(sessionId))[0]?.execution?.outcome === 'completed', 'completion record')
  const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
  if (!resolved || resolved.status !== 'approved' || resolved.answeredBy !== 'http-token') {
    throw new Error('Resolved approval record mismatch: ' + JSON.stringify(resolved))
  }

  // Durable list/read without a window: the session appears and the pending
  // approvals are cleared.
  const list = await api('GET', '/api/chats?limit=50')
  if (list.status !== 200 || !(list.body.items ?? []).some((item: any) => item.id === sessionId)) {
    throw new Error('Durable chat list with no window missed the session: ' + JSON.stringify(list))
  }
  const read = await api('GET', '/api/chats/' + encodeURIComponent(sessionId) + '?view=web&limit=50')
  if (read.status !== 200) throw new Error('Durable chat read failed: ' + JSON.stringify(read))
  if ((read.body.approvals ?? []).length !== 0) {
    throw new Error('Resolved approval still listed as pending: ' + JSON.stringify(read.body.approvals))
  }
  const finished = await findRun(sessionId)
  const text = (finished?.reply.contentParts ?? [])
    .filter((part: any) => part.type === 'text')
    .map((part: any) => part.text)
    .join('')
  if (!text.includes('Done.')) throw new Error('Resumed reply missing: ' + text)

  console.log('VERIFIED_ACCEPTANCE marker=' + markerCount() + ' answeredBy=' + resolved.answeredBy)
  app.quit()
}

app.whenReady().then(main).catch((error) => {
  console.error('PROBE_FAILED', error)
  app.exit(1)
})
`

const startProvider = async (commandText: string) => {
  let requests = 0
  const server: Server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    request.on('end', () => {
      requests += 1
      let parsed: { messages?: { role?: string }[] } = {}
      try {
        parsed = JSON.parse(body) as { messages?: { role?: string }[] }
      } catch {}
      const hasToolResult = (parsed.messages ?? []).some((message) => message.role === 'tool')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (chunk: Record<string, unknown>) => {
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'probe-chunk',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'probe-model',
              choices: [{ index: 0, ...chunk }],
            }) +
            '\n\n'
        )
      }
      if (!hasToolResult) {
        send({
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_probe_1',
                type: 'function',
                function: { name: 'run_command', arguments: JSON.stringify({ command: commandText }) },
              },
            ],
          },
          finish_reason: null,
        })
        send({ delta: {}, finish_reason: 'tool_calls' })
      } else {
        send({ delta: { role: 'assistant', content: 'Done.' }, finish_reason: null })
        send({ delta: {}, finish_reason: 'stop' })
      }
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('Provider server did not bind a port')
  return {
    url: 'http://127.0.0.1:' + address.port + '/v1',
    requests: () => requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

let bundleDir = ''
let probeEntry = ''

beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), 'lumina-acceptance-rehearsal-'))
  probeEntry = join(bundleDir, 'rehearsal-probe.cjs')
  await build({
    stdin: { resolveDir: root, loader: 'ts', contents: PROBE },
    outfile: probeEntry,
    tsconfig: join(root, 'tsconfig.json'),
    bundle: true,
    platform: 'node',
    // Vite defaults plus .cjs, matching vitest.config.ts and electron-vite.
    resolveExtensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
    // libsql's native binding cannot be inlined; ws stays a runtime require.
    external: ['electron', 'libsql', 'ws'],
    logLevel: 'silent',
  })
  await writeFile(
    join(bundleDir, 'package.json'),
    JSON.stringify({ name: 'lumina-acceptance-rehearsal', main: 'rehearsal-probe.cjs' })
  )
  await symlink(join(root, 'node_modules'), join(bundleDir, 'node_modules'), 'junction')
}, 60_000)

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
})

function electronExecutable(): string {
  const electron: unknown = require('electron')
  if (typeof electron !== 'string') throw new Error('Could not resolve the Electron executable.')
  return electron
}

function probeEnv(profileDir: string, workspaceDir: string, providerUrl: string, approvalMinutes: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LUMINA_MAIN_BASIC_CHAT: '1',
    LUMINA_BASIC_CHAT_PROBE_PROFILE: profileDir,
    LUMINA_PROBE_WORKSPACE: workspaceDir,
    LUMINA_PROBE_PROVIDER_URL: providerUrl,
    LUMINA_PROBE_APPROVAL_MINUTES: String(approvalMinutes),
    LUMINA_PROBE_COMMAND: COMMAND,
    // The live storage open runs the legacy-session reader window; point it at
    // the production renderer build like the Slice 7e migration rehearsal.
    LUMINA_LEGACY_RENDERER_HTML: join(root, 'release/app/dist/renderer/index.html'),
    LUMINA_LEGACY_PRELOAD: join(root, 'out/preload/index.js'),
  }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

async function makeDirs() {
  const directory = await mkdtemp(join(tmpdir(), 'lumina-acceptance-rehearsal-case-'))
  const profileDir = join(directory, 'profile')
  const workspaceDir = join(directory, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  return { directory, profileDir, workspaceDir }
}

async function markerLines(workspaceDir: string): Promise<number> {
  const file = join(workspaceDir, 'marker.txt')
  if (!existsSync(file)) return 0
  const text = await readFile(file, 'utf8')
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0).length
}

it('answers a pending approval over HTTP with the desktop window destroyed, once, and resyncs a late subscriber', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await run(
      electronExecutable(),
      ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir],
      {
        env: probeEnv(profileDir, workspaceDir, provider.url, 5),
        timeout: 100_000,
        windowsHide: true,
      }
    )
    expect(result.stdout).toContain('VERIFIED_ACCEPTANCE')
    expect(result.stdout).toContain('answeredBy=http-token')
    // One provider request for the tool-call turn, one for the resumed turn.
    expect(provider.requests()).toBe(2)
    expect(await markerLines(workspaceDir)).toBe(1)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 115_000)
