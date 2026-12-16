// Slice 7h pass 5: isolated Electron rehearsal of main-host Judge reviews.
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

const PROBE = `
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const role = process.env.LUMINA_PROBE_ROLE ?? ''
const workspace = process.env.LUMINA_PROBE_WORKSPACE!
const providerUrl = process.env.LUMINA_PROBE_PROVIDER_URL!

async function waitUntil(check: () => Promise<boolean> | boolean, label: string, timeout = 40000): Promise<void> {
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
  app.on('window-all-closed', () => {})
  writeFileSync(
    join(profile, 'config.json'),
    JSON.stringify({
      configVersion: 10,
      settings: {
        language: 'en',
        runBudgets: { approvalMinutes: 5 },
        providers: { openai: { apiKey: 'sentinel-probe-key', apiHost: providerUrl } },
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
  const { PtcSupervisor } = await import('./src/main/sandbox/ptc-supervisor')
  const storage = await openBasicChatStorage()
  const ptcSupervisor = new PtcSupervisor({
    resolveWorkerPath: () => process.env.LUMINA_PROBE_PTC_WORKER!,
    createLog: (toolCallId) => ({ path: join(profile, 'ptc-' + toolCallId + '.log'), append: () => {} }),
  })
  let owner: BrowserWindow | undefined
  registerBasicChatRunHandlers(() => owner?.webContents, async () => storage, undefined, ptcSupervisor)

  const openWindow = async (): Promise<BrowserWindow> => {
    const win = new BrowserWindow({ show: false, webPreferences: { preload: join(profile, 'probe-preload.cjs') } })
    await win.loadURL('about:blank')
    owner = win
    return win
  }
  const call = (win: BrowserWindow, channel: string, payload: unknown) =>
    win.webContents.executeJavaScript(
      '(async () => await window.probeInvoke(' + JSON.stringify(channel) + ', ' + JSON.stringify(payload) + '))()'
    ) as Promise<any>
  const readReviews = (sessionId: string) => storage.readJudgeReviews!(sessionId)
  const readApprovals = (sessionId: string) => storage.readApprovalRequests!(sessionId)
  const findRun = async (sessionId: string) => (await storage.read(sessionId))?.session.runs[0]
  const startSession = async (win: BrowserWindow) => {
    const session = (await call(win, 'basic-chat:create', { provider: 'openai', modelId: 'probe-model' })) as { id: string }
    const updated = await storage.updateSessionSettings(
      session.id,
      {
        provider: 'openai',
        modelId: 'probe-model',
        workingDirectories: [workspace],
        commandApprovalMode: 'smart',
        executorJudge: { enabled: true, mode: 'supervised' },
      },
      null
    )
    if (!updated) throw new Error('Could not update the session settings')
    return session.id
  }
  const waitReview = (sessionId: string, status: string) =>
    waitUntil(async () => (await readReviews(sessionId)).some((review) => review.status === status), 'review ' + status)
  const partOf = async (sessionId: string, runId?: string) => {
    const run = await findRun(sessionId)
    return (run?.reply.contentParts ?? []).find(
      (part: any) => part.type === 'executor-judge' && (!runId || part.runId === runId)
    ) as any
  }

  if (role === 'flow') {
    let win = await openWindow()
    const sessionId = await startSession(win)
    const sent = await call(win, 'basic-chat:send', { sessionId, commandId: randomUUID(), text: 'Do the work.' })
    if (!sent || typeof sent !== 'object' || !('id' in sent)) throw new Error('Send not admitted: ' + JSON.stringify(sent))
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'executor turn completion')
    await waitReview(sessionId, 'awaiting_approval')
    const review = (await readReviews(sessionId))[0]
    if (!review || review.mode !== 'supervised' || !review.issues?.length) {
      throw new Error('Auto-review record mismatch: ' + JSON.stringify(review))
    }
    // Supervised gate persisted and projected as the read-only part.
    const part = await partOf(sessionId, review.runId)
    if (!part || part.status !== 'awaiting_approval' || part.reviewId !== review.reviewId) {
      throw new Error('Projected part mismatch: ' + JSON.stringify(part))
    }
    // The Judge write and install attempts were denied with no approval request.
    if (existsSync(join(workspace, 'marker.txt'))) throw new Error('Judge write ran')
    if ((await readApprovals(sessionId)).length !== 0) {
      throw new Error('Judge tools created approval requests: ' + JSON.stringify(await readApprovals(sessionId)))
    }
    // Closing and reopening the window leaves the review record readable.
    win.destroy()
    owner = undefined
    win = await openWindow()
    const reopened = (await call(win, 'basic-chat:judge-read', sessionId)) as any[]
    if (!reopened.some((item) => item.reviewId === review.reviewId && item.status === 'awaiting_approval')) {
      throw new Error('Review not readable after reopen: ' + JSON.stringify(reopened))
    }
    const approved = await call(win, 'basic-chat:judge-answer', {
      sessionId,
      reviewId: review.reviewId,
      action: 'approve',
    })
    if (approved?.status !== 'ok') throw new Error('Approve failed: ' + JSON.stringify(approved))
    await waitUntil(
      async () => (await readReviews(sessionId)).some((item) => item.reviewId === review.reviewId && item.status === 'unverified'),
      'terminal unverified'
    )
    // Second review: cancel at its gate stops it.
    const second = await call(win, 'basic-chat:judge-start', { sessionId, replyMessageId: sent.reply.id })
    if (second?.status !== 'started') throw new Error('Second start failed: ' + JSON.stringify(second))
    await waitUntil(
      async () => (await readReviews(sessionId)).some((item) => item.reviewId === second.review.reviewId && item.status === 'awaiting_approval'),
      'second review awaiting'
    )
    const cancelled = await call(win, 'basic-chat:judge-answer', {
      sessionId,
      reviewId: second.review.reviewId,
      action: 'cancel',
    })
    if (cancelled?.status !== 'ok') throw new Error('Cancel failed: ' + JSON.stringify(cancelled))
    await waitUntil(
      async () => (await readReviews(sessionId)).some((item) => item.reviewId === second.review.reviewId && item.status === 'cancelled'),
      'second review cancelled'
    )
    const cancelledPart = await partOf(sessionId, second.review.runId)
    if (!cancelledPart || cancelledPart.status !== 'cancelled' || cancelledPart.runId !== second.review.runId) {
      throw new Error('Cancelled projection mismatch: ' + JSON.stringify(cancelledPart))
    }
    if ((await readApprovals(sessionId)).length !== 0) throw new Error('Approval requests leaked')
    console.log('VERIFIED_JUDGE_FLOW')
    app.quit()
    return
  }

  if (role === 'crash-start') {
    const win = await openWindow()
    const sessionId = await startSession(win)
    await call(win, 'basic-chat:send', { sessionId, commandId: randomUUID(), text: 'Hold the judge.' })
    await waitUntil(async () => (await findRun(sessionId))?.status === 'completed', 'executor turn completion')
    await waitUntil(async () => (await readReviews(sessionId)).some((item) => item.status === 'running'), 'running review')
    const review = (await readReviews(sessionId))[0]
    writeFileSync(join(profile, 'session-id'), sessionId)
    writeFileSync(join(profile, 'review-id'), review.reviewId)
    writeFileSync(join(profile, 'crash-ready'), 'running')
    await new Promise<void>(() => {})
    return
  }

  if (role === 'crash-recover') {
    const sessionId = readFileSync(join(profile, 'session-id'), 'utf8')
    const reviewId = readFileSync(join(profile, 'review-id'), 'utf8')
    await waitUntil(async () => (await readReviews(sessionId)).some((item) => item.reviewId === reviewId && item.status === 'interrupted'), 'interrupted review')
    const review = (await readReviews(sessionId)).find((item) => item.reviewId === reviewId)
    if (!review) throw new Error('Review missing after restart')
    const part = await partOf(sessionId, review.runId)
    if (!part || part.status !== 'cancelled' || part.reviewId !== reviewId) {
      throw new Error('Interrupted projection mismatch: ' + JSON.stringify(part))
    }
    if ((await readApprovals(sessionId)).length !== 0) throw new Error('Approval requests leaked')
    console.log('VERIFIED_JUDGE_RESTART')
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

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => (part && typeof part === 'object' ? textOf((part as { text?: unknown }).text) : '')).join('')
  return ''
}

const JUDGE_TOOL_CODE =
  "let out='';\n" +
  "try { await run_command({ command: 'Set-Content -Path marker.txt -Value x' }); out += 'write-allowed' } catch (e) { out += 'write-denied' }\n" +
  "try { await run_command({ command: 'npm install' }); out += '|install-allowed' } catch (e) { out += '|install-denied' }\n" +
  "try { await run_command({ command: 'Get-Content src/file.ts' }); out += '|read-ok' } catch (e) { out += '|read-denied' }\n" +
  "return out;"

const NEEDS_CORRECTION = JSON.stringify({ status: 'needs_correction', issues: ['Major: Judge tool probe issue'] })
const UNVERIFIED = JSON.stringify({ status: 'unverified', summary: 'Could not verify.' })

/** Scripted OpenAI-compatible provider serving both Executor and Judge requests. */
async function startProvider(options: { holdJudge?: boolean } = {}): Promise<ProviderServer> {
  let requests = 0
  let judgeRequests = 0
  const held: Array<() => void> = []
  const server: Server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    request.on('end', () => {
      requests += 1
      let parsed: { messages?: { role?: string; content?: unknown }[] } = {}
      try {
        parsed = JSON.parse(body) as typeof parsed
      } catch {}
      const messages = parsed.messages ?? []
      const isJudge = messages.some((message) => textOf(message.content).includes('strict, read-only code reviewer'))
      if (isJudge && options.holdJudge) {
        held.push(() => response.end())
        return
      }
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
      if (isJudge) {
        const index = judgeRequests
        judgeRequests += 1
        const hasToolResult = messages.some((message) => message.role === 'tool')
        if (index === 0 && !hasToolResult) {
          send({
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_judge_1',
                  type: 'function',
                  function: { name: 'run_program', arguments: JSON.stringify({ code: JUDGE_TOOL_CODE }) },
                },
              ],
            },
            finish_reason: null,
          })
          send({ delta: {}, finish_reason: 'tool_calls' })
        } else {
          const content = index === 1 || index === 3 ? NEEDS_CORRECTION : UNVERIFIED
          send({ delta: { role: 'assistant', content }, finish_reason: null })
          send({ delta: {}, finish_reason: 'stop' })
        }
      } else {
        send({ delta: { role: 'assistant', content: 'Work done.' }, finish_reason: null })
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
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const release of held.splice(0)) release()
        server.close(() => resolveClose())
      }),
  }
}

let bundleDir = ''
let probeEntry = ''

beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), 'lumina-judge-rehearsal-'))
  probeEntry = join(bundleDir, 'rehearsal-probe.cjs')
  await build({
    stdin: { resolveDir: root, loader: 'ts', contents: PROBE },
    outfile: probeEntry,
    tsconfig: join(root, 'tsconfig.json'),
    bundle: true,
    platform: 'node',
    resolveExtensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
    external: ['electron', 'libsql'],
    logLevel: 'silent',
  })
  await writeFile(
    join(bundleDir, 'package.json'),
    JSON.stringify({ name: 'lumina-judge-rehearsal', main: 'rehearsal-probe.cjs' })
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

function probeEnv(profileDir: string, workspaceDir: string, role: string, providerUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LUMINA_MAIN_BASIC_CHAT: '1',
    LUMINA_BASIC_CHAT_PROBE_PROFILE: profileDir,
    LUMINA_PROBE_WORKSPACE: workspaceDir,
    LUMINA_PROBE_ROLE: role,
    LUMINA_PROBE_PROVIDER_URL: providerUrl,
    LUMINA_PROBE_PTC_WORKER: join(root, 'assets/ptc/ptc-worker.mjs'),
    LUMINA_LEGACY_RENDERER_HTML: join(root, 'release/app/dist/renderer/index.html'),
    LUMINA_LEGACY_PRELOAD: join(root, 'out/preload/index.js'),
  }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function launch(profileDir: string, workspaceDir: string, role: string, providerUrl: string) {
  return run(electronExecutable(), ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir], {
    env: probeEnv(profileDir, workspaceDir, role, providerUrl),
    timeout: 120_000,
    windowsHide: true,
  })
}

async function makeDirs() {
  const directory = await mkdtemp(join(tmpdir(), 'lumina-judge-rehearsal-case-'))
  const profileDir = join(directory, 'profile')
  const workspaceDir = join(directory, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(join(workspaceDir, 'src'), { recursive: true })
  await writeFile(join(workspaceDir, 'src', 'file.ts'), 'export const x = 1\n')
  return { directory, profileDir, workspaceDir }
}

it('runs auto-review in main, answers the gate via IPC, survives window reopen and cancels a review', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider()
  try {
    const result = await launch(profileDir, workspaceDir, 'flow', provider.url)
    expect(result.stdout).toContain('VERIFIED_JUDGE_FLOW')
    // Requests: executor turn, judge tool-call, judge needs_correction verdict,
    // executor correction, judge unverified verdict, second review's judge verdict.
    expect(provider.requests()).toBe(6)
    expect(existsSync(join(workspaceDir, 'marker.txt'))).toBe(false)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 120_000)

it('marks a review interrupted on restart with zero replayed model or tool calls', async () => {
  const { directory, profileDir, workspaceDir } = await makeDirs()
  const provider = await startProvider({ holdJudge: true })
  try {
    const child = spawn(electronExecutable(), ['--disable-gpu', '--user-data-dir=' + profileDir, bundleDir], {
      env: probeEnv(profileDir, workspaceDir, 'crash-start', provider.url),
      windowsHide: true,
    })
    const logs: string[] = []
    child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()))
    const readyFile = join(profileDir, 'crash-ready')
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline && !existsSync(readyFile)) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    if (!existsSync(readyFile)) throw new Error('Crash probe never reached a running review: ' + logs.join(''))
    const before = provider.requests()
    expect(before).toBe(2)
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit())
    })
    try {
      await run('taskkill', ['/F', '/T', '/PID', String(child.pid)])
    } catch (error) {
      throw new Error('taskkill failed: ' + String(error))
    }
    await exited
    const recovered = await launch(profileDir, workspaceDir, 'crash-recover', provider.url)
    expect(recovered.stdout).toContain('VERIFIED_JUDGE_RESTART')
    // Nothing replayed: no new provider requests after the restart.
    expect(provider.requests()).toBe(before)
    expect(existsSync(join(workspaceDir, 'marker.txt'))).toBe(false)
  } finally {
    await provider.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 150_000)
