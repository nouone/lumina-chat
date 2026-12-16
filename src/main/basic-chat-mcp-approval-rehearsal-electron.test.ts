// Slice 7g: isolated Electron rehearsal of MCP tool approvals in the main-host
// work-mode loop. Same pattern as basic-chat-approval-rehearsal-electron.test.ts:
// isolated Electron profiles, real SQLite session storage, real main-frame IPC,
// real main-host MCP execution through McpService, a fixture stdio MCP server
// that writes one marker file per tool call, and a local OpenAI-compatible
// provider server.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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

const ECHO_TOOL = 'mcp__fixture__echo'
const SLOW_TOOL = 'mcp__fixture__slow'
const RUN_PROGRAM_CODE =
  "const r = await run_command({ command: 'Add-Content -Path nested.txt -Value hi' }); return r.stdout;"

// Fixture stdio MCP server: every tools/call writes one marker file into the
// marker directory passed as argv[2]. `slow` delays its response so the
// harness can kill the app after the effect and before completion lands.
const FIXTURE_SERVER = `
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'

const markerDirectory = process.argv[2]
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const sendError = (id, code, message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n')
const tools = [
  {
    name: 'echo',
    description: 'Write a marker file per call and echo the supplied text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'slow',
    description: 'Write a marker file per call and answer slowly',
    inputSchema: { type: 'object', properties: {} },
  },
]
const mark = () => {
  mkdirSync(markerDirectory, { recursive: true })
  writeFileSync(
    join(markerDirectory, 'call-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.txt'),
    'called'
  )
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const { id, method, params } = message
  if (method === 'server/discover') return sendError(id, -32601, 'Method not found')
  if (method === 'initialize') {
    return send(id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1.0.0' },
    })
  }
  if (method === 'tools/list') return send(id, { tools })
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo') {
      mark()
      return send(id, { content: [{ type: 'text', text: String(args.text ?? '') }], isError: false })
    }
    if (name === 'slow') {
      mark()
      setTimeout(() => send(id, { content: [{ type: 'text', text: 'slow done' }], isError: false }), 20000)
      return
    }
    return sendError(id, -32602, 'Unknown tool')
  }
  return sendError(id, -32601, 'Method not found')
})
`

const PROBE = `
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const role = process.env.LUMINA_PROBE_ROLE ?? ''
const workspace = process.env.LUMINA_PROBE_WORKSPACE!
const providerUrl = process.env.LUMINA_PROBE_PROVIDER_URL!
const approvalMinutes = Number(process.env.LUMINA_PROBE_APPROVAL_MINUTES ?? '5')
const nodePath = process.env.LUMINA_PROBE_NODE!
const fixtureScript = process.env.LUMINA_PROBE_MCP_SCRIPT!
const markerDirectory = join(workspace, 'mcp-markers')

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

async function main(): Promise<void> {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  // Keep the main process alive while the window is closed for the reopen check.
  app.on('window-all-closed', () => {})
  writeFileSync(
    join(profile, 'config.json'),
    JSON.stringify({
      configVersion: 10,
      settings: {
        language: 'en',
        runBudgets: { approvalMinutes },
        providers: {
          openai: { apiKey: 'sentinel-probe-key', apiHost: providerUrl },
        },
        mcp: {
          servers: [
            {
              id: 'fixture',
              name: 'Fixture',
              enabled: true,
              protocolMode: 'legacy',
              transport: { type: 'stdio', command: nodePath, args: [fixtureScript, markerDirectory] },
            },
          ],
        },
      },
    })
  )
  writeFileSync(
    join(profile, 'probe-preload.cjs'),
    "const { contextBridge, ipcRenderer } = require('electron')\\n" +
      "contextBridge.exposeInMainWorld('probeInvoke', (channel, payload) => ipcRenderer.invoke(channel, payload))\\n" +
      "contextBridge.exposeInMainWorld('probeOn', (channel, cb) => { ipcRenderer.on(channel, (_event, payload) => cb(payload)) })\\n"
  )

  const { openBasicChatStorage } = await import('./src/main/basic-chat-session-storage')
  const { registerBasicChatRunHandlers } = await import('./src/main/basic-chat-run-ipc')
  const { createMainMcpRuntime } = await import('./src/main/mcp/mcp-runtime')
  const { McpSecretStore } = await import('./src/main/mcp/mcp-secrets')
  const { desktopCredentialEncryption } = await import('./src/main/desktop-credential-encryption')
  const { desktopSettings } = await import('./src/main/store-node')
  const { PtcSupervisor } = await import('./src/main/sandbox/ptc-supervisor')
  const storage = await openBasicChatStorage()
  const fakeEncryption = {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from('enc:' + value),
    decrypt: (bytes: Buffer) => bytes.toString().slice(4),
  }
  const secretStore = new McpSecretStore(profile, fakeEncryption as never)
  // Sentinels must never reach a renderer-visible payload or event.
  if (secretStore.get('fixture').revision === 0) {
    secretStore.update({
      serverId: 'fixture',
      env: { FIXTURE_API_KEY: 'SENTINEL_ENV_7G' },
      headers: { Authorization: 'Bearer SENTINEL_HEADER_7G' },
      oauth: { tokens: { access_token: 'SENTINEL_TOKEN_7G' } },
    })
  }
  const mcpRuntime = createMainMcpRuntime({
    userDataDir: profile,
    encryption: desktopCredentialEncryption,
    secretStore,
    readSettings: () => desktopSettings.readForOperation().settings,
  })
  const ptcSupervisor = new PtcSupervisor({
    resolveWorkerPath: () => process.env.LUMINA_PROBE_PTC_WORKER!,
    createLog: (toolCallId) => ({ path: join(profile, 'ptc-' + toolCallId + '.log'), append: () => {} }),
  })
  let owner: BrowserWindow | undefined
  registerBasicChatRunHandlers(
    () => owner?.webContents,
    async () => storage,
    mcpRuntime,
    ptcSupervisor
  )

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
  const markerCount = () => {
    if (!existsSync(markerDirectory)) return 0
    return readdirSync(markerDirectory).filter((name) => name.startsWith('call-')).length
  }
  const readRequests = (sessionId: string) => storage.readApprovalRequests!(sessionId)
  const findRun = async (sessionId: string) => {
    const read = await storage.read(sessionId)
    return read?.session.runs[0]
  }
  const startSession = async (win: BrowserWindow, extraSettings: Record<string, unknown> = {}) => {
    const session = (await call(win, 'basic-chat:create', { provider: 'openai', modelId: 'probe-model' })) as {
      id: string
    }
    const updated = await storage.updateSessionSettings(
      session.id,
      {
        agentMode: { value: 'on', locked: false, lockReason: null },
        commandApprovalMode: 'smart',
        workingDirectories: [workspace],
        ...extraSettings,
      },
      null
    )
    if (!updated) throw new Error('Could not update the session settings')
    return session.id
  }
  const sendTurn = async (win: BrowserWindow, sessionId: string) => {
    const sent = await call(win, 'basic-chat:send', {
      sessionId,
      commandId: randomUUID(),
      text: 'Run the fixture MCP tool.',
    })
    if (!sent || typeof sent !== 'object' || !('id' in sent)) {
      throw new Error('Send was not admitted: ' + JSON.stringify(sent))
    }
    return sent
  }
  const waitPending = (sessionId: string) =>
    waitUntil(async () => (await readRequests(sessionId)).some((request) => request.status === 'pending'), 'pending MCP approval')
  const pendingRequest = async (sessionId: string) => {
    const request = (await readRequests(sessionId)).find((candidate) => candidate.status === 'pending')
    if (!request) throw new Error('Pending MCP approval request is missing')
    return request
  }
  const verifyPendingMcp = (
    pending: any,
    expected: { toolName: string; rawToolName: string; previewIncludes: string }
  ) => {
    if (pending.toolName !== expected.toolName) {
      throw new Error('Unexpected pending MCP tool: ' + pending.toolName)
    }
    if (pending.uiPayload?.type !== 'mcp_tool_approval') {
      throw new Error('Unexpected MCP approval payload: ' + JSON.stringify(pending.uiPayload))
    }
    if (
      pending.uiPayload.serverId !== 'fixture' ||
      pending.uiPayload.serverName !== 'Fixture' ||
      pending.uiPayload.toolName !== expected.rawToolName
    ) {
      throw new Error('Unexpected MCP payload binding: ' + JSON.stringify(pending.uiPayload))
    }
    if (!String(pending.uiPayload.argsPreview).includes(expected.previewIncludes)) {
      throw new Error('MCP args preview missing reviewed arguments: ' + pending.uiPayload.argsPreview)
    }
    if (
      !pending.mcp ||
      pending.mcp.serverId !== 'fixture' ||
      typeof pending.mcp.configRevision !== 'string' ||
      pending.mcp.configRevision.length === 0
    ) {
      throw new Error('Missing MCP server binding: ' + JSON.stringify(pending.mcp))
    }
  }
  const pausedPart = async (sessionId: string, toolCallId: string) => {
    const run = await findRun(sessionId)
    return run?.reply.contentParts.find(
      (part) => part.type === 'tool-call' && part.toolCallId === toolCallId
    ) as any
  }
  const replyText = (run: any) =>
    (run?.reply.contentParts ?? [])
      .filter((candidate: any) => candidate.type === 'text')
      .map((candidate: any) => candidate.text as string)
      .join('')
  const stopRuntime = async () => {
    ptcSupervisor.killAll()
    await mcpRuntime.service.stop().catch(() => undefined)
  }
  const SECRET_VALUES = ['SENTINEL_ENV_7G', 'SENTINEL_HEADER_7G', 'SENTINEL_TOKEN_7G']
  const startListening = (win: BrowserWindow) =>
    win.webContents.executeJavaScript(
      "window.__probeEvents = [];" +
        "for (const channel of ['basic-chat:approval-mirror','basic-chat:tool-progress','basic-chat:run-mirror','mcp:service:status']) {" +
        "window.probeOn(channel, function (payload) { window.__probeEvents.push({ channel: channel, payload: payload }) });}" +
        "'ok'"
    )
  const collectedEvents = (win: BrowserWindow) =>
    win.webContents.executeJavaScript('window.__probeEvents') as Promise<unknown[]>
  const assertNoSecrets = (value: unknown, label: string) => {
    const dump = JSON.stringify(value)
    for (const secret of SECRET_VALUES) {
      if (dump.indexOf(secret) !== -1) throw new Error('Secret leaked in ' + label + ': ' + secret)
    }
  }
  const nestedFile = join(workspace, 'nested.txt')
  const nestedContent = () => (existsSync(nestedFile) ? readFileSync(nestedFile, 'utf8') : '')

  if (role === 'approve') {
    const win = await openWindow()
    await startListening(win)
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    verifyPendingMcp(pending, { toolName: 'mcp__fixture__echo', rawToolName: 'echo', previewIncludes: '"hello"' })
    const waiting = await findRun(sessionId)
    if (waiting?.status !== 'waiting') throw new Error('Run is not waiting: ' + waiting?.status)
    const paused = await pausedPart(sessionId, pending.toolCallId)
    if (!paused || paused.state !== 'paused' || paused.pauseReason?.type !== 'mcp_tool_approval') {
      throw new Error('Paused MCP tool part missing: ' + JSON.stringify(paused))
    }
    if (markerCount() !== 0) throw new Error('MCP tool ran before approval: ' + markerCount())
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'approve',
    })
    if (answer?.status !== 'approved') throw new Error('Approve failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'approved MCP turn completion')
    if (markerCount() !== 1) throw new Error('MCP marker count after approve was ' + markerCount())
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== 'approved' || resolved.execution?.outcome !== 'completed') {
      throw new Error('MCP approval record mismatch: ' + JSON.stringify(resolved))
    }
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === pending.toolCallId
    ) as any
    if (!part || part.state !== 'result') {
      throw new Error('MCP tool part was not projected as a result: ' + JSON.stringify(part))
    }
    if (!replyText(finished).includes('Done.')) {
      throw new Error('Resumed reply missing: ' + replyText(finished))
    }
    const tainted = finished?.tainted === true || finished?.reply?.basicChatRun?.tainted === true
    if (!tainted) {
      throw new Error('Run was not tainted by the successful MCP result: ' + JSON.stringify(finished?.reply?.basicChatRun))
    }
    // No env, header or token value appears in any renderer-visible payload or event.
    const events = await collectedEvents(win)
    const requestsRead = await readRequests(sessionId)
    const sessionRead = await storage.read(sessionId)
    assertNoSecrets({ events: events, requests: requestsRead, session: sessionRead, answer: answer, finished: finished },
      'MCP approve renderer payloads')
    if (events.some((event: any) => event.channel === 'basic-chat:approval-mirror') !== true) {
      throw new Error('Approval mirror events were not observed by the renderer')
    }
    console.log('VERIFIED_MCP_APPROVE')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'deny') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    verifyPendingMcp(pending, { toolName: 'mcp__fixture__echo', rawToolName: 'echo', previewIncludes: '"hello"' })
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'deny',
    })
    if (answer?.status !== 'denied') throw new Error('Deny failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'denied MCP turn completion')
    if (markerCount() !== 0) throw new Error('Denied MCP tool wrote a marker: ' + markerCount())
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== 'denied' || resolved.answeredBy !== 'desktop-main-window') {
      throw new Error('Denied MCP approval record mismatch: ' + JSON.stringify(resolved))
    }
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === pending.toolCallId
    ) as any
    if (!part || part.state !== 'error' || !String(part.result?.error ?? '').includes('MCP tool denied by user.')) {
      throw new Error('Denied MCP tool part mismatch: ' + JSON.stringify(part))
    }
    if (!replyText(finished).includes('Done.')) {
      throw new Error('Denied MCP turn did not continue: ' + replyText(finished))
    }
    console.log('VERIFIED_MCP_DENY')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'pending-start') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    verifyPendingMcp(pending, { toolName: 'mcp__fixture__echo', rawToolName: 'echo', previewIncludes: '"hello"' })
    const run = await findRun(sessionId)
    if (run?.status !== 'waiting') throw new Error('Run is not waiting: ' + run?.status)
    const paused = await pausedPart(sessionId, pending.toolCallId)
    if (!paused || paused.state !== 'paused') throw new Error('Paused MCP tool part missing: ' + JSON.stringify(paused))
    if (markerCount() !== 0) throw new Error('MCP tool ran while pending: ' + markerCount())
    writeFileSync(join(profile, 'mcp-session-id'), sessionId)
    writeFileSync(join(profile, 'mcp-request-id'), pending.requestId)
    writeFileSync(
      join(profile, 'mcp-request-times'),
      JSON.stringify({ createdAt: pending.createdAt, expiresAt: pending.expiresAt })
    )
    console.log('VERIFIED_MCP_PENDING_START')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'pending-approve') {
    const sessionId = readFileSync(join(profile, 'mcp-session-id'), 'utf8')
    const requestId = readFileSync(join(profile, 'mcp-request-id'), 'utf8')
    const times = JSON.parse(readFileSync(join(profile, 'mcp-request-times'), 'utf8')) as {
      createdAt: number
      expiresAt: number
    }
    const win = await openWindow()
    const reopened = (await call(win, 'basic-chat:read-approvals', sessionId)) as any[]
    const stillPending = reopened.find((request) => request.requestId === requestId)
    if (!stillPending || stillPending.status !== 'pending') {
      throw new Error('MCP approval not pending after restart: ' + JSON.stringify(reopened))
    }
    if (stillPending.createdAt !== times.createdAt || stillPending.expiresAt !== times.expiresAt) {
      throw new Error('MCP approval deadline changed across restart')
    }
    if (stillPending.expiresAt <= Date.now()) throw new Error('Reopened MCP approval already expired')
    verifyPendingMcp(stillPending, { toolName: 'mcp__fixture__echo', rawToolName: 'echo', previewIncludes: '"hello"' })
    const waiting = await findRun(sessionId)
    if (waiting?.status !== 'waiting') throw new Error('Run is not waiting after restart: ' + waiting?.status)
    const paused = await pausedPart(sessionId, stillPending.toolCallId)
    if (!paused || paused.state !== 'paused' || paused.pauseReason?.type !== 'mcp_tool_approval') {
      throw new Error('Paused MCP tool part missing after restart: ' + JSON.stringify(paused))
    }
    if (markerCount() !== 0) throw new Error('MCP tool ran before restart approval: ' + markerCount())
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId,
      decision: 'approve',
    })
    if (answer?.status !== 'approved') throw new Error('Approve after restart failed: ' + JSON.stringify(answer))
    await waitUntil(
      async () => (await findRun(sessionId))?.status === 'completed',
      'approved MCP turn completion after restart'
    )
    if (markerCount() !== 1) throw new Error('MCP marker count after restart approve was ' + markerCount())
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === requestId)
    if (!resolved || resolved.status !== 'approved' || resolved.execution?.outcome !== 'completed') {
      throw new Error('MCP approval record mismatch after restart: ' + JSON.stringify(resolved))
    }
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === stillPending.toolCallId
    ) as any
    if (!part || part.state !== 'result') {
      throw new Error('MCP tool part was not a result after restart: ' + JSON.stringify(part))
    }
    if (!replyText(finished).includes('Done.')) {
      throw new Error('Resumed reply missing after restart: ' + replyText(finished))
    }
    console.log('VERIFIED_MCP_RESTART_APPROVE')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'crash-start') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    verifyPendingMcp(pending, { toolName: 'mcp__fixture__slow', rawToolName: 'slow', previewIncludes: '{}' })
    writeFileSync(join(profile, 'mcp-session-id'), sessionId)
    writeFileSync(join(profile, 'mcp-request-id'), pending.requestId)
    // Fire the approve without awaiting: the slow fixture writes its marker,
    // then the harness kills this process before the result can persist.
    await win.webContents.executeJavaScript(
      '(() => { window.probeInvoke(' +
        JSON.stringify('basic-chat:answer-approval') +
        ', ' +
        JSON.stringify({ sessionId, requestId: pending.requestId, decision: 'approve' }) +
        '); return true })()'
    )
    await waitUntil(() => markerCount() > 0, 'fixture MCP marker before kill', 30000)
    writeFileSync(join(profile, 'crash-ready'), 'markers=' + markerCount())
    await new Promise<void>(() => {})
    return
  }

  if (role === 'crash-recover') {
    const sessionId = readFileSync(join(profile, 'mcp-session-id'), 'utf8')
    const requestId = readFileSync(join(profile, 'mcp-request-id'), 'utf8')
    const win = await openWindow()
    // Readiness barrier: the handler awaits service open, including recovery.
    await call(win, 'basic-chat:read-approvals', sessionId)
    try {
      await waitUntil(async () => {
        const request = (await readRequests(sessionId)).find((candidate) => candidate.requestId === requestId)
        return request?.execution?.outcome === 'unknown'
      }, 'unknown outcome reconciliation')
    } catch (error) {
      const debugRequests = await readRequests(sessionId)
      const debugRead = await storage.read(sessionId)
      throw new Error(
        'Recovery state requests=' +
          JSON.stringify(debugRequests) +
          ' runs=' +
          JSON.stringify(debugRead?.session.runs.map((candidate) => candidate.status)) +
          ' parts=' +
          JSON.stringify(debugRead?.messages.map((message) => message.contentParts))
      )
    }
    const request = (await readRequests(sessionId)).find((candidate) => candidate.requestId === requestId)
    if (!request || request.status !== 'approved') {
      throw new Error('MCP request status after crash: ' + JSON.stringify(request))
    }
    const run = await findRun(sessionId)
    if (run?.status !== 'interrupted') throw new Error('Recovered MCP run status: ' + run?.status)
    const part = run.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === request.toolCallId
    ) as any
    if (!part || part.state !== 'error' || !String(part.result?.error).includes('Outcome unknown')) {
      throw new Error('MCP outcome-unknown projection missing: ' + JSON.stringify(part))
    }
    if (markerCount() !== 1) throw new Error('MCP marker count after crash recovery was ' + markerCount())
    console.log('VERIFIED_MCP_CRASH_OUTCOME_UNKNOWN')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'unattended') {
    const win = await openWindow()
    // Autonomous mode makes the run unattended; Judge itself stays disabled so
    // the service-owned auto-review (7h) does not add provider requests here.
    const sessionId = await startSession(win, { executorJudge: { enabled: false, mode: 'autonomous' } })
    await sendTurn(win, sessionId)
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'unattended MCP turn completion')
    const requests = await readRequests(sessionId)
    if (requests.length !== 0) throw new Error('Unattended MCP run created approval requests: ' + JSON.stringify(requests))
    if (markerCount() !== 0) throw new Error('Unattended run ran the MCP tool: ' + markerCount())
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find((candidate) => candidate.type === 'tool-call') as any
    const denialText = String(part?.result?.error ?? part?.result?.stderr ?? '')
    if (
      !part ||
      part.state !== 'error' ||
      !denialText.includes('This remote tool has no reviewed action policy.')
    ) {
      throw new Error('Unattended MCP denial mismatch: ' + JSON.stringify(part))
    }
    console.log('VERIFIED_MCP_UNATTENDED_DENY')
    await stopRuntime()
    app.quit()
    return
  }

  const waitPtcPending = (sessionId: string) =>
    waitUntil(async () => (await readRequests(sessionId)).some((request) => request.status === 'pending'), 'pending nested PTC approval')
  const ptcPendingRequest = async (sessionId: string) => {
    const request = (await readRequests(sessionId)).find((candidate) => candidate.status === 'pending')
    if (!request) throw new Error('Pending nested PTC request is missing')
    return request
  }
  const verifyPtcNested = (pending: any) => {
    if (pending.toolName !== 'run_command') throw new Error('Unexpected nested tool: ' + pending.toolName)
    if (pending.uiPayload?.type !== 'user_exec_approval') {
      throw new Error('Unexpected nested payload: ' + JSON.stringify(pending.uiPayload))
    }
    const nested = pending.nested
    if (!nested || !String(nested.executionId).startsWith('main-ptc-')) {
      throw new Error('Missing nested binding: ' + JSON.stringify(nested))
    }
    const expectedCallId = nested.executionId + '#' + nested.callIndex
    if (nested.callId !== expectedCallId) throw new Error('Nested callId is not bound to the execution: ' + JSON.stringify(nested))
    if (pending.toolCallId !== 'call_probe_1') throw new Error('Nested request not bound to the outer part: ' + pending.toolCallId)
  }
  const ptcReplyPart = async (sessionId: string, toolCallId: string) => {
    const run = await findRun(sessionId)
    return run?.reply.contentParts.find(
      (part) => part.type === 'tool-call' && part.toolCallId === toolCallId
    ) as any
  }

  if (role === 'ptc-approve') {
    const win = await openWindow()
    await startListening(win)
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPtcPending(sessionId)
    const pending = await ptcPendingRequest(sessionId)
    verifyPtcNested(pending)
    const paused = await ptcReplyPart(sessionId, 'call_probe_1')
    if (!paused || paused.toolName !== 'run_program' || paused.state !== 'paused') {
      throw new Error('Outer run_program part is not paused: ' + JSON.stringify(paused))
    }
    if (nestedContent() !== '') throw new Error('Inner command ran before approval: ' + nestedContent())
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'approve',
    })
    if (answer?.status !== 'approved') throw new Error('Approve failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'approved PTC turn completion')
    if (nestedContent().trim() !== 'hi') throw new Error('Nested command effect mismatch: ' + nestedContent())
    const part = await ptcReplyPart(sessionId, 'call_probe_1')
    if (!part || part.state !== 'result' || part.result?.status !== 'completed') {
      throw new Error('Outer run_program part did not complete: ' + JSON.stringify(part))
    }
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== 'approved' || resolved.execution?.outcome !== 'completed') {
      throw new Error('Nested approval record mismatch: ' + JSON.stringify(resolved))
    }
    await waitUntil(() => ptcSupervisor.activeCount === 0, 'PTC worker exit after completion')
    const events = await collectedEvents(win)
    const requestsRead = await readRequests(sessionId)
    const sessionRead = await storage.read(sessionId)
    assertNoSecrets({ events: events, requests: requestsRead, session: sessionRead, answer: answer, finished: await findRun(sessionId) },
      'PTC approve renderer payloads')
    const progressEvents = events.filter((event: any) => event.channel === 'basic-chat:tool-progress')
    if (progressEvents.length === 0) throw new Error('No tool-progress events observed')
    console.log('VERIFIED_PTC_APPROVE')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'ptc-deny') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPtcPending(sessionId)
    const pending = await ptcPendingRequest(sessionId)
    verifyPtcNested(pending)
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'deny',
    })
    if (answer?.status !== 'denied') throw new Error('Deny failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'denied PTC turn completion')
    await waitUntil(() => ptcSupervisor.activeCount === 0, 'PTC worker cancels on deny')
    if (nestedContent() !== '') throw new Error('Denied inner command wrote its effect: ' + nestedContent())
    const part = await ptcReplyPart(sessionId, 'call_probe_1')
    if (!part || part.state !== 'error') throw new Error('Denied PTC part mismatch: ' + JSON.stringify(part))
    console.log('VERIFIED_PTC_DENY')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'ptc-pending-start') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPtcPending(sessionId)
    const pending = await ptcPendingRequest(sessionId)
    verifyPtcNested(pending)
    writeFileSync(join(profile, 'ptc-session-id'), sessionId)
    writeFileSync(join(profile, 'ptc-request-id'), pending.requestId)
    if (nestedContent() !== '') throw new Error('Inner command ran while pending: ' + nestedContent())
    console.log('VERIFIED_PTC_PENDING_START')
    await stopRuntime()
    app.quit()
    return
  }

  if (role === 'ptc-pending-answer') {
    const sessionId = readFileSync(join(profile, 'ptc-session-id'), 'utf8')
    const requestId = readFileSync(join(profile, 'ptc-request-id'), 'utf8')
    const win = await openWindow()
    const reopened = (await call(win, 'basic-chat:read-approvals', sessionId)) as any[]
    const stillPending = reopened.find((request) => request.requestId === requestId)
    if (!stillPending || stillPending.status !== 'pending') {
      throw new Error('Nested approval not pending after restart: ' + JSON.stringify(reopened))
    }
    verifyPtcNested(stillPending)
    if (nestedContent() !== '') throw new Error('Inner command ran before restart approval: ' + nestedContent())
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId,
      decision: 'approve',
    })
    if (answer?.status !== 'approved') throw new Error('Restart approve failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'restart-approved PTC turn completion')
    const lines = nestedContent().trim().split('\\n').filter((line) => line.length > 0)
    if (lines.length !== 1 || lines[0] !== 'hi') throw new Error('Nested effect not executed exactly once: ' + nestedContent())
    const requests = await readRequests(sessionId)
    if (requests.length !== 1 || requests[0].status !== 'approved') {
      throw new Error('Restart approval requests mismatch (program replay?): ' + JSON.stringify(requests))
    }
    const part = await ptcReplyPart(sessionId, 'call_probe_1')
    if (!part || part.state !== 'error' || String(part.result?.error ?? '').indexOf('not active') === -1) {
      throw new Error('Restarted program was not settled as gone: ' + JSON.stringify(part))
    }
    console.log('VERIFIED_PTC_RESTART_ANSWER')
    await stopRuntime()
    app.quit()
    return
  }

  throw new Error('Unknown probe role ' + role)
}

app
  .whenReady()
  .then(main)
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    app.exit(1)
  })
`

interface ProviderServer {
  url: string
  requests: () => number
  close: () => Promise<void>
}

// Local OpenAI-compatible provider: first request asks for the given tool call,
// the request after a tool result answers with final text.
async function startProvider(toolName: string, args: Record<string, unknown>): Promise<ProviderServer> {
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
                function: { name: toolName, arguments: JSON.stringify(args) },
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
  bundleDir = await mkdtemp(join(tmpdir(), 'lumina-mcp-approval-rehearsal-'))
  probeEntry = join(bundleDir, 'rehearsal-probe.cjs')
  await build({
    stdin: { resolveDir: root, loader: 'ts', contents: PROBE },
    outfile: probeEntry,
    tsconfig: join(root, 'tsconfig.json'),
    bundle: true,
    platform: 'node',
    // Vite defaults plus .cjs, matching vitest.config.ts and electron-vite.
    resolveExtensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
    // libsql's native binding cannot be inlined; it must resolve from the app root.
    external: ['electron', 'libsql'],
    logLevel: 'silent',
  })
  await writeFile(
    join(bundleDir, 'package.json'),
    JSON.stringify({ name: 'lumina-mcp-approval-rehearsal', main: 'rehearsal-probe.cjs' })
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

function probeEnv(
  profileDir: string,
  workspaceDir: string,
  role: string,
  providerUrl: string,
  approvalMinutes: number,
  fixtureScript: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LUMINA_MAIN_BASIC_CHAT: '1',
    LUMINA_BASIC_CHAT_PROBE_PROFILE: profileDir,
    LUMINA_PROBE_WORKSPACE: workspaceDir,
    LUMINA_PROBE_ROLE: role,
    LUMINA_PROBE_PROVIDER_URL: providerUrl,
    LUMINA_PROBE_APPROVAL_MINUTES: String(approvalMinutes),
    LUMINA_PROBE_NODE: process.execPath,
    LUMINA_PROBE_MCP_SCRIPT: fixtureScript,
    LUMINA_PROBE_PTC_WORKER: join(root, 'assets/ptc/ptc-worker.mjs'),
    // The live storage open runs the legacy-session reader window; point it at
    // the production renderer build like the Slice 7e migration rehearsal.
    LUMINA_LEGACY_RENDERER_HTML: join(root, 'release/app/dist/renderer/index.html'),
    LUMINA_LEGACY_PRELOAD: join(root, 'out/preload/index.js'),
  }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function launch(
  profileDir: string,
  workspaceDir: string,
  role: string,
  providerUrl: string,
  approvalMinutes: number,
  fixtureScript: string
) {
  return run(electronExecutable(), ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir], {
    env: probeEnv(profileDir, workspaceDir, role, providerUrl, approvalMinutes, fixtureScript),
    timeout: 120_000,
    windowsHide: true,
  })
}

async function makeCase() {
  const directory = await mkdtemp(join(tmpdir(), 'lumina-mcp-approval-rehearsal-case-'))
  const profileDir = join(directory, 'profile')
  const workspaceDir = join(directory, 'workspace')
  const fixtureScript = join(directory, 'fixture-mcp-server.mjs')
  await mkdir(profileDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  await writeFile(fixtureScript, FIXTURE_SERVER)
  return { directory, profileDir, workspaceDir, fixtureScript }
}

async function markerFiles(workspaceDir: string): Promise<number> {
  const directory = join(workspaceDir, 'mcp-markers')
  if (!existsSync(directory)) return 0
  return (await readdir(directory)).filter((name) => name.startsWith('call-')).length
}

it('approves an MCP tool once and runs the fixture tool exactly once', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider(ECHO_TOOL, { text: 'hello' })
  try {
    const result = await launch(profileDir, workspaceDir, 'approve', provider.url, 5, fixtureScript)
    expect(result.stdout).toContain('VERIFIED_MCP_APPROVE')
    // One provider request for the tool-call turn, one for the resumed turn.
    expect(provider.requests()).toBe(2)
    expect(await markerFiles(workspaceDir)).toBe(1)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('denies an MCP tool without running the fixture tool', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider(ECHO_TOOL, { text: 'hello' })
  try {
    const result = await launch(profileDir, workspaceDir, 'deny', provider.url, 5, fixtureScript)
    expect(result.stdout).toContain('VERIFIED_MCP_DENY')
    expect(provider.requests()).toBe(2)
    expect(await markerFiles(workspaceDir)).toBe(0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('keeps a pending MCP approval answerable across an app restart and approves once', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider(ECHO_TOOL, { text: 'hello' })
  try {
    const started = await launch(profileDir, workspaceDir, 'pending-start', provider.url, 5, fixtureScript)
    expect(started.stdout).toContain('VERIFIED_MCP_PENDING_START')
    expect(await markerFiles(workspaceDir)).toBe(0)
    const restarted = await launch(profileDir, workspaceDir, 'pending-approve', provider.url, 5, fixtureScript)
    expect(restarted.stdout).toContain('VERIFIED_MCP_RESTART_APPROVE')
    // One provider request before the restart, one resumed request after it.
    expect(provider.requests()).toBe(2)
    expect(await markerFiles(workspaceDir)).toBe(1)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 150_000)

it('never re-runs an MCP call crashed after execution intent and before completion', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider(SLOW_TOOL, {})
  try {
    const child = spawn(
      electronExecutable(),
      ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir],
      {
        env: probeEnv(profileDir, workspaceDir, 'crash-start', provider.url, 5, fixtureScript),
        windowsHide: true,
      }
    )
    const logs: string[] = []
    child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()))
    const readyFile = join(profileDir, 'crash-ready')
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline && !existsSync(readyFile)) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    if (!existsSync(readyFile)) throw new Error('Crash probe never ran the MCP tool: ' + logs.join(''))
    expect(logs.join('')).not.toContain('ERR')
    expect(await markerFiles(workspaceDir)).toBe(1)
    expect(provider.requests()).toBe(1)
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit())
    })
    // Kill the whole tree so the slow fixture server is not left running.
    try {
      await run('taskkill', ['/F', '/T', '/PID', String(child.pid)])
    } catch (error) {
      throw new Error('taskkill failed: ' + String(error))
    }
    await exited
    const recovered = await launch(profileDir, workspaceDir, 'crash-recover', provider.url, 5, fixtureScript)
    expect(recovered.stdout).toContain('VERIFIED_MCP_CRASH_OUTCOME_UNKNOWN')
    // Recovery must not send any provider request; the call is never re-run.
    expect(provider.requests()).toBe(1)
    expect(await markerFiles(workspaceDir)).toBe(1)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 150_000)

it('pauses a run_program inner command, approves once and completes the program', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider('run_program', { code: RUN_PROGRAM_CODE })
  try {
    const result = await launch(profileDir, workspaceDir, 'ptc-approve', provider.url, 5, fixtureScript)
    expect(result.stdout).toContain('VERIFIED_PTC_APPROVE')
    expect(provider.requests()).toBe(2)
    const nested = await readFile(join(workspaceDir, 'nested.txt'), 'utf8').catch(() => '')
    expect(nested.trim()).toBe('hi')
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('denies a pending run_program inner command and cancels the worker', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider('run_program', { code: RUN_PROGRAM_CODE })
  try {
    const result = await launch(profileDir, workspaceDir, 'ptc-deny', provider.url, 5, fixtureScript)
    expect(result.stdout).toContain('VERIFIED_PTC_DENY')
    expect(provider.requests()).toBe(2)
    expect(existsSync(join(workspaceDir, 'nested.txt'))).toBe(false)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 150_000)

it('keeps a pending nested run_program approval answerable after restart with no replay', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider('run_program', { code: RUN_PROGRAM_CODE })
  try {
    const started = await launch(profileDir, workspaceDir, 'ptc-pending-start', provider.url, 5, fixtureScript)
    expect(started.stdout).toContain('VERIFIED_PTC_PENDING_START')
    expect(existsSync(join(workspaceDir, 'nested.txt'))).toBe(false)
    const restarted = await launch(profileDir, workspaceDir, 'ptc-pending-answer', provider.url, 5, fixtureScript)
    expect(restarted.stdout).toContain('VERIFIED_PTC_RESTART_ANSWER')
    // One provider request per process (tool call, then resumed turn); no program replay.
    expect(provider.requests()).toBe(2)
    const nested = await readFile(join(workspaceDir, 'nested.txt'), 'utf8').catch(() => '')
    expect(nested.trim().split('\n').filter((line) => line.length > 0)).toEqual(['hi'])
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 180_000)

it('denies an MCP tool name with no reviewed action policy in an unattended run', async () => {
  const { directory, profileDir, workspaceDir, fixtureScript } = await makeCase()
  const provider = await startProvider(ECHO_TOOL, { text: 'hello' })
  try {
    const result = await launch(profileDir, workspaceDir, 'unattended', provider.url, 5, fixtureScript)
    expect(result.stdout).toContain('VERIFIED_MCP_UNATTENDED_DENY')
    expect(provider.requests()).toBe(2)
    expect(await markerFiles(workspaceDir)).toBe(0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)
