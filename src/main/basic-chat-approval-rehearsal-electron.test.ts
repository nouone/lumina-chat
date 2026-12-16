// Slice 7f pass 5: isolated Electron rehearsal of main-host work-mode approvals.
// Same pattern as the Slice 7d/7e rehearsal tests and basic-chat-run-electron:
// isolated Electron profiles, real SQLite session storage, real main-frame IPC,
// real main-host tool execution, and a local OpenAI-compatible provider server.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
const SLOW_COMMAND = 'Add-Content -Path marker.txt -Value run; Start-Sleep -Seconds 15'

const PROBE = `
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const role = process.env.LUMINA_PROBE_ROLE ?? ''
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
      },
    })
  )
  writeFileSync(
    join(profile, 'probe-preload.cjs'),
    "const { contextBridge, ipcRenderer } = require('electron')\\n" +
      "contextBridge.exposeInMainWorld('probeInvoke', (channel, payload) => ipcRenderer.invoke(channel, payload))\\n"
  )

  const { openBasicChatStorage } = await import('./src/main/basic-chat-session-storage')
  const { registerBasicChatRunHandlers } = await import('./src/main/basic-chat-run-ipc')
  const storage = await openBasicChatStorage()
  let owner: BrowserWindow | undefined
  registerBasicChatRunHandlers(
    () => owner?.webContents,
    async () => storage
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
    const file = join(workspace, 'marker.txt')
    if (!existsSync(file)) return 0
    return readFileSync(file, 'utf8').split(/\\r?\\n/).filter((line) => line.trim().length > 0).length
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
      text: 'Run the fixture command.',
    })
    if (!sent || typeof sent !== 'object' || !('id' in sent)) {
      throw new Error('Send was not admitted: ' + JSON.stringify(sent))
    }
    return sent
  }
  const waitPending = (sessionId: string) =>
    waitUntil(async () => (await readRequests(sessionId)).some((request) => request.status === 'pending'), 'pending approval')
  const pendingRequest = async (sessionId: string) => {
    const request = (await readRequests(sessionId)).find((candidate) => candidate.status === 'pending')
    if (!request) throw new Error('Pending approval request is missing')
    return request
  }

  if (role === 'reopen-approve') {
    let win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    if (pending.expiresAt - pending.createdAt !== approvalMinutes * 60_000) {
      throw new Error('Unexpected approval deadline: ' + (pending.expiresAt - pending.createdAt))
    }
    if (pending.uiPayload.type !== 'user_exec_approval' || pending.uiPayload.command !== command) {
      throw new Error('Unexpected approval payload: ' + JSON.stringify(pending.uiPayload))
    }
    const waiting = await findRun(sessionId)
    if (waiting?.status !== 'waiting') throw new Error('Run is not waiting: ' + waiting?.status)
    const paused = waiting.reply.contentParts.find(
      (part) => part.type === 'tool-call' && part.toolCallId === pending.toolCallId
    ) as any
    if (!paused || paused.state !== 'paused') throw new Error('Paused tool part missing')
    // Close and reopen the window: the request and its service deadline survive.
    win.destroy()
    owner = undefined
    win = await openWindow()
    const reopened = (await call(win, 'basic-chat:read-approvals', sessionId)) as any[]
    const stillPending = reopened.find((request) => request.requestId === pending.requestId)
    if (!stillPending || stillPending.status !== 'pending') {
      throw new Error('Approval not pending after reopen: ' + JSON.stringify(reopened))
    }
    if (stillPending.expiresAt !== pending.expiresAt || stillPending.createdAt !== pending.createdAt) {
      throw new Error('Approval deadline changed after reopen')
    }
    if (stillPending.expiresAt <= Date.now()) throw new Error('Reopened approval already expired')
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'approve',
    })
    if (answer?.status !== 'approved') throw new Error('Approve failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'approved turn completion')
    if (markerCount() !== 1) throw new Error('Marker count after approve was ' + markerCount())
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== 'approved' || resolved.execution?.outcome !== 'completed') {
      throw new Error('Approval record mismatch: ' + JSON.stringify(resolved))
    }
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === pending.toolCallId
    ) as any
    if (!part || part.state !== 'result') throw new Error('Tool part was not projected as a result: ' + JSON.stringify(part))
    const text = finished?.reply.contentParts
      .filter((candidate) => candidate.type === 'text')
      .map((candidate) => (candidate as { text: string }).text)
      .join('')
    if (!text || !text.includes('Done.')) throw new Error('Resumed reply missing: ' + text)
    console.log('VERIFIED_REOPEN_APPROVE')
    app.quit()
    return
  }

  if (role === 'deny') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    const answer = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'deny',
    })
    if (answer?.status !== 'denied') throw new Error('Deny failed: ' + JSON.stringify(answer))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'denied turn completion')
    if (markerCount() !== 0) throw new Error('Denied command wrote the marker: ' + markerCount())
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== 'denied' || resolved.answeredBy !== 'desktop-main-window') {
      throw new Error('Denied approval record mismatch: ' + JSON.stringify(resolved))
    }
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === pending.toolCallId
    ) as any
    if (!part || part.state !== 'error' || !String(part.result?.stderr).includes('Command denied by user.')) {
      throw new Error('Denied tool part mismatch: ' + JSON.stringify(part))
    }
    console.log('VERIFIED_DENY')
    app.quit()
    return
  }

  if (role === 'expiry') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    await waitUntil(() => Date.now() > pending.expiresAt + 150, 'approval expiry', approvalMinutes * 60_000 + 30_000)
    const readAfter = (await call(win, 'basic-chat:read-approvals', sessionId)) as any[]
    const expired = readAfter.find((request) => request.requestId === pending.requestId)
    if (!expired || expired.status !== 'expired') throw new Error('Approval did not expire: ' + JSON.stringify(expired))
    await waitUntil(async () => {
      const run = await findRun(sessionId)
      return run !== undefined && run.status !== 'running' && run.status !== 'waiting'
    }, 'settled run after expiry')
    if (markerCount() !== 0) throw new Error('Expired command wrote the marker: ' + markerCount())
    const settled = await findRun(sessionId)
    if (settled?.status !== 'interrupted') throw new Error('Expired run settled as ' + settled?.status)
    const part = settled.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === pending.toolCallId
    ) as any
    if (!part || part.state !== 'error' || !String(part.result?.stderr).includes('approval expired')) {
      throw new Error('Expired tool part mismatch: ' + JSON.stringify(part))
    }
    const late = await call(win, 'basic-chat:answer-approval', {
      sessionId,
      requestId: pending.requestId,
      decision: 'approve',
    })
    if (late?.status !== 'conflict') throw new Error('Late approve was not a conflict: ' + JSON.stringify(late))
    if (markerCount() !== 0) throw new Error('Late approve ran the expired command')
    console.log('VERIFIED_EXPIRY')
    app.quit()
    return
  }

  if (role === 'unattended') {
    const win = await openWindow()
    // Autonomous mode makes the run unattended; Judge itself stays disabled so
    // the service-owned auto-review (7h) does not add provider requests here.
    const sessionId = await startSession(win, { executorJudge: { enabled: false, mode: 'autonomous' } })
    await sendTurn(win, sessionId)
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'unattended turn completion')
    const requests = await readRequests(sessionId)
    if (requests.length !== 0) throw new Error('Unattended run created approval requests: ' + JSON.stringify(requests))
    if (markerCount() !== 0) throw new Error('Unattended run wrote the marker: ' + markerCount())
    const finished = await findRun(sessionId)
    const part = finished?.reply.contentParts.find((candidate) => candidate.type === 'tool-call') as any
    const denialText = String(part?.result?.stderr ?? part?.result?.error ?? '')
    if (!part || part.state !== 'error' || !denialText.includes('Unverifiable tools are unavailable to unattended runs.')) {
      throw new Error('Unattended denial mismatch: ' + JSON.stringify(part))
    }
    console.log('VERIFIED_UNATTENDED_DENIAL')
    app.quit()
    return
  }

  if (role === 'concurrent') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    const approve = { sessionId, requestId: pending.requestId, decision: 'approve' }
    const deny = { sessionId, requestId: pending.requestId, decision: 'deny' }
    const answers = (await win.webContents.executeJavaScript(
      '(async () => Promise.all([' +
        'window.probeInvoke(' + JSON.stringify('basic-chat:answer-approval') + ', ' + JSON.stringify(approve) + '),' +
        'window.probeInvoke(' + JSON.stringify('basic-chat:answer-approval') + ', ' + JSON.stringify(deny) + ')' +
        ']))()'
    )) as any[]
    const statuses = answers.map((answer) => answer?.status)
    const approved = statuses.filter((status) => status === 'approved').length === 1
    const denied = statuses.filter((status) => status === 'denied').length === 1
    if ((approved && denied) || (!approved && !denied) || !statuses.includes('conflict')) {
      throw new Error('Concurrent answers were not first-wins/conflict: ' + JSON.stringify(statuses))
    }
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'concurrent-answer turn completion')
    const expectedMarker = approved ? 1 : 0
    if (markerCount() !== expectedMarker) {
      throw new Error('Marker count ' + markerCount() + ' did not match winner approved=' + approved)
    }
    const resolved = (await readRequests(sessionId)).find((request) => request.requestId === pending.requestId)
    if (!resolved || resolved.status !== (approved ? 'approved' : 'denied')) {
      throw new Error('Concurrent approval record mismatch: ' + JSON.stringify(resolved))
    }
    if (approved && resolved.execution?.outcome !== 'completed') {
      throw new Error('Winning approve did not complete: ' + JSON.stringify(resolved.execution))
    }
    console.log('VERIFIED_CONCURRENT_ANSWER ' + (approved ? 'approve' : 'deny'))
    app.quit()
    return
  }

  if (role === 'crash-start') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await sendTurn(win, sessionId)
    await waitPending(sessionId)
    const pending = await pendingRequest(sessionId)
    writeFileSync(join(profile, 'session-id'), sessionId)
    writeFileSync(join(profile, 'request-id'), pending.requestId)
    // Fire the approve without awaiting: the slow fixture writes the marker,
    // then the harness kills this process before the result can persist.
    await win.webContents.executeJavaScript(
      '(() => { window.probeInvoke(' +
        JSON.stringify('basic-chat:answer-approval') +
        ', ' +
        JSON.stringify({ sessionId, requestId: pending.requestId, decision: 'approve' }) +
        '); return true })()'
    )
    await waitUntil(() => markerCount() > 0, 'fixture marker before kill', 30000)
    writeFileSync(join(profile, 'crash-ready'), 'marker=' + markerCount())
    await new Promise<void>(() => {})
    return
  }

  if (role === 'crash-recover') {
    const sessionId = readFileSync(join(profile, 'session-id'), 'utf8')
    const requestId = readFileSync(join(profile, 'request-id'), 'utf8')
    try {
      await waitUntil(async () => {
        const request = (await readRequests(sessionId)).find((candidate) => candidate.requestId === requestId)
        return request?.execution?.outcome === 'unknown'
      }, 'unknown outcome reconciliation')
    } catch (error) {
      const debugRequests = await readRequests(sessionId)
      const debugRead = await storage.read(sessionId)
      throw new Error(
        'Recovery state requests=' + JSON.stringify(debugRequests) +
          ' runs=' + JSON.stringify(debugRead?.session.runs.map((candidate) => candidate.status)) +
          ' parts=' + JSON.stringify(debugRead?.messages.map((message) => message.contentParts))
      )
    }
    const request = (await readRequests(sessionId)).find((candidate) => candidate.requestId === requestId)
    if (!request || request.status !== 'approved') {
      throw new Error('Request status after crash: ' + JSON.stringify(request))
    }
    const run = await findRun(sessionId)
    if (run?.status !== 'interrupted') throw new Error('Recovered run status: ' + run?.status)
    const part = run.reply.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === request.toolCallId
    ) as any
    if (!part || part.state !== 'error' || !String(part.result?.error).includes('Outcome unknown')) {
      throw new Error('Outcome-unknown projection missing: ' + JSON.stringify(part))
    }
    if (markerCount() !== 1) throw new Error('Marker count after crash recovery was ' + markerCount())
    console.log('VERIFIED_CRASH_OUTCOME_UNKNOWN')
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

// Local OpenAI-compatible provider: first request asks for run_command, the
// request after a tool result answers with final text.
async function startProvider(command: string): Promise<ProviderServer> {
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
                function: { name: 'run_command', arguments: JSON.stringify({ command }) },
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
  bundleDir = await mkdtemp(join(tmpdir(), 'lumina-approval-rehearsal-'))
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
    JSON.stringify({ name: 'lumina-approval-rehearsal', main: 'rehearsal-probe.cjs' })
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
  command: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LUMINA_MAIN_BASIC_CHAT: '1',
    LUMINA_BASIC_CHAT_PROBE_PROFILE: profileDir,
    LUMINA_PROBE_WORKSPACE: workspaceDir,
    LUMINA_PROBE_ROLE: role,
    LUMINA_PROBE_PROVIDER_URL: providerUrl,
    LUMINA_PROBE_APPROVAL_MINUTES: String(approvalMinutes),
    LUMINA_PROBE_COMMAND: command,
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
  command: string
) {
  return run(electronExecutable(), ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir], {
    env: probeEnv(profileDir, workspaceDir, role, providerUrl, approvalMinutes, command),
    timeout: 120_000,
    windowsHide: true,
  })
}

async function makeDirs() {
  const directory = await mkdtemp(join(tmpdir(), 'lumina-approval-rehearsal-case-'))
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

it('keeps a pending approval answerable after the window is closed and reopened, then approves once and resumes', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await launch(profileDir, workspaceDir, 'reopen-approve', provider.url, 5, COMMAND)
    expect(result.stdout).toContain('VERIFIED_REOPEN_APPROVE')
    // One provider request for the tool-call turn, one for the resumed turn.
    expect(provider.requests()).toBe(2)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('denies a pending command without writing the marker and continues the turn', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await launch(profileDir, workspaceDir, 'deny', provider.url, 5, COMMAND)
    expect(result.stdout).toContain('VERIFIED_DENY')
    expect(provider.requests()).toBe(2)
    expect(await markerLines(workspaceDir)).toBe(0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('expires an unanswered approval without executing or sending a provider request for it', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await launch(profileDir, workspaceDir, 'expiry', provider.url, 1, COMMAND)
    expect(result.stdout).toContain('VERIFIED_EXPIRY')
    // Only the initial tool-call request; no resumed provider request.
    expect(provider.requests()).toBe(1)
    expect(await markerLines(workspaceDir)).toBe(0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 180_000)

it('surfaces outcome unknown after a crash mid-approval and never re-runs the call', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(SLOW_COMMAND)
  try {
    const child = spawn(
      electronExecutable(),
      ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir],
      {
        env: probeEnv(profileDir, workspaceDir, 'crash-start', provider.url, 5, SLOW_COMMAND),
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
    if (!existsSync(readyFile)) throw new Error('Crash probe never approved: ' + logs.join(''))
    expect(logs.join('')).not.toContain('ERR')
    expect(await markerLines(workspaceDir)).toBe(1)
    expect(provider.requests()).toBe(1)
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit())
    })
    // Kill the whole tree so the sleeping fixture command is not left running.
    try {
      await run('taskkill', ['/F', '/T', '/PID', String(child.pid)])
    } catch (error) {
      throw new Error('taskkill failed: ' + String(error))
    }
    await exited
    const recovered = await launch(profileDir, workspaceDir, 'crash-recover', provider.url, 5, SLOW_COMMAND)
    expect(recovered.stdout).toContain('VERIFIED_CRASH_OUTCOME_UNKNOWN')
    // Recovery must not send any provider request; the marker stays at one.
    expect(provider.requests()).toBe(1)
    expect(await markerLines(workspaceDir)).toBe(1)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 150_000)

it('denies an unverifiable tool in an unattended run without creating an approval request', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await launch(profileDir, workspaceDir, 'unattended', provider.url, 5, COMMAND)
    expect(result.stdout).toContain('VERIFIED_UNATTENDED_DENIAL')
    expect(provider.requests()).toBe(2)
    expect(await markerLines(workspaceDir)).toBe(0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('resolves concurrent approve and deny answers first-wins with a conflict for the second', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider(COMMAND)
  try {
    const result = await launch(profileDir, workspaceDir, 'concurrent', provider.url, 5, COMMAND)
    expect(result.stdout).toMatch(/VERIFIED_CONCURRENT_ANSWER (approve|deny)/)
    expect(provider.requests()).toBe(2)
    const lines = await markerLines(workspaceDir)
    expect(lines).toBe(result.stdout.includes('VERIFIED_CONCURRENT_ANSWER approve') ? 1 : 0)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)
