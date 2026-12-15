import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const root = resolve(__dirname, '../..')

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'finishes a main-host basic chat run after its renderer window is destroyed',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lumina-basic-chat-electron-'))
    const entry = join(directory, 'basic-chat-probe.cjs')
    try {
      await build({
        stdin: {
          resolveDir: root,
          loader: 'ts',
          contents: `
            import { app, BrowserWindow } from 'electron'
            import { randomUUID } from 'node:crypto'
            import { createServer, type Server } from 'node:http'
            import { writeFileSync } from 'node:fs'
            import { join } from 'node:path'
            import type { BasicChatRun, BasicChatSelection, BasicChatSession, BasicChatStorage } from './src/shared/basic-chat-runs'
            import type { Message } from './src/shared/types'

            /** In-memory probe storage; the run owner is main, so the probe only checks durability here. */
            class ProbeStorage implements BasicChatStorage {
              readonly sessions = new Map<string, { session: BasicChatSession; revision: number; messages: Message[] }>()
              readonly queued = new Map<string, { id: string; kind: 'compaction'; createdAt: number; prompt?: string; force?: boolean; conversationAnchorId?: string }[]>()
              async create(session: BasicChatSession): Promise<void> {
                this.sessions.set(session.id, { session: structuredClone(session), revision: 0, messages: [] })
              }
              async read(sessionId: string) {
                const entry = this.sessions.get(sessionId)
                if (!entry) return undefined
                return {
                  session: structuredClone(entry.session),
                  revision: entry.revision,
                  messages: structuredClone(entry.messages),
                  settings: {} as const,
                }
              }
              async admit(sessionId: string, admittedRun: BasicChatRun, revision: number | null): Promise<void> {
                const entry = this.sessions.get(sessionId)
                if (!entry) throw new Error('Probe session is missing')
                entry.session.runs.push(structuredClone(admittedRun))
                entry.revision = (revision ?? 0) + 1
              }
              async checkpoint(sessionId: string, checkpointedRun: BasicChatRun): Promise<void> {
                const entry = this.sessions.get(sessionId)
                if (!entry) throw new Error('Probe session is missing')
                const index = entry.session.runs.findIndex((existing) => existing.id === checkpointedRun.id)
                if (index < 0) throw new Error('Probe run is missing')
                entry.session.runs[index] = structuredClone(checkpointedRun)
              }
              async readSessionHeader(sessionId: string) {
                const entry = this.sessions.get(sessionId)
                if (!entry) return null
                return {
                  header: { id: sessionId, name: 'New Chat', type: 'chat', settings: entry.session.selection },
                  revision: entry.revision,
                  activeThreadId: 'probe-thread',
                  summary: { lastSummaryMessageId: undefined },
                  control: { generatingAssistantCount: entry.messages.some((message) => message.generating) ? 1 : 0 },
                }
              }
              async readSessionContextSource(request: { sessionId: string }) {
                const entry = this.sessions.get(request.sessionId)
                if (!entry) return null
                return {
                  header: { id: request.sessionId, settings: entry.session.selection },
                  thread: { threadId: 'probe-thread' },
                  revision: entry.revision,
                  candidateMessages: entry.messages,
                  compactionPoints: [],
                  mode: 'full-path',
                  beforeTarget: {
                    userMessageCount: 0,
                    hasAssistantMessage: false,
                    hasLegacyCommandHistory: false,
                    sandboxSeedAttachments: [],
                    fileResourceKeys: [],
                  },
                  pathMessageIds: entry.messages.map((message) => message.id),
                }
              }
              async checkpointCompaction(sessionId: string, run: NonNullable<BasicChatSession['compaction']>) {
                const entry = this.sessions.get(sessionId)
                if (!entry) throw new Error('Probe session is missing')
                entry.session.compaction = structuredClone(run)
              }
              async commitCompaction(sessionId: string, operation: { summary: Message }) {
                const entry = this.sessions.get(sessionId)
                if (!entry) throw new Error('Probe session is missing')
                entry.messages.push(structuredClone(operation.summary))
                entry.revision += 1
                return { applied: true, revision: entry.revision }
              }
              async queueCompaction(
                sessionId: string,
                entry: { id: string; kind: 'compaction'; createdAt: number; prompt?: string; force?: boolean; conversationAnchorId?: string }
              ): Promise<void> {
                const queued = this.queued.get(sessionId) ?? []
                queued.push(entry)
                this.queued.set(sessionId, queued)
              }
              async readQueuedCompactions(sessionId: string) {
                return this.queued.get(sessionId) ?? []
              }
              async removeQueuedCompaction(sessionId: string, entryId: string): Promise<void> {
                this.queued.set(sessionId, (this.queued.get(sessionId) ?? []).filter((entry) => entry.id !== entryId))
              }
            }

            async function main(): Promise<void> {
              const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
              app.setPath('userData', profile)
              app.setPath('sessionData', profile)
              // Keep the main process alive when the renderer window goes away; the
              // probe quits explicitly after verifying the finished run.
              app.on('window-all-closed', () => {})

              // A local OpenAI-compatible server stands in for the provider endpoint.
              let serverPort = 0
              const server: Server = await new Promise((resolveServer) => {
                const instance = createServer((request, response) => {
                  response.writeHead(200, { 'content-type': 'text/event-stream' })
                  const chunks = [
                    { delta: { role: 'assistant', content: 'main-host ' }, finish: null },
                    { delta: { content: 'reply survived' }, finish: null },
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
                  resolveServer(instance)
                  if (address && typeof address === 'object') serverPort = address.port
                })
              })

              writeFileSync(
                join(profile, 'config.json'),
                JSON.stringify({
                  configVersion: 10,
                  settings: {
                    language: 'en',
                    providers: {
                      openai: { apiKey: 'sentinel-probe-key', apiHost: 'http://127.0.0.1:' + serverPort + '/v1' },
                    },
                  },
                })
              )

              const { registerBasicChatRunHandlers } = await import('./src/main/basic-chat-run-ipc')
              const storage = new ProbeStorage()
              let owner: BrowserWindow | undefined = new BrowserWindow({
                show: false,
                webPreferences: { preload: join(profile, 'basic-chat-preload.cjs') },
              })
              const hasActiveRuns = registerBasicChatRunHandlers(
                () => owner?.webContents as never,
                async () => storage
              )
              await owner.loadURL('about:blank')
              const admitted = (await owner.webContents.executeJavaScript(
                '(async () => {' +
                  'const session = await window.probeInvoke("basic-chat:create", { provider: "openai", modelId: "probe-model" });' +
                  'const run = await window.probeInvoke("basic-chat:send", { sessionId: session.id, commandId: ' +
                  JSON.stringify(randomUUID()) +
                  ', text: "Hello" });' +
                  'return { sessionId: session.id, runId: run.id };' +
                '})()'
              )) as { sessionId: string; runId: string }

              // The renderer dies mid-run; main must finish and persist the terminal state.
              owner.destroy()
              owner = undefined

              const deadline = Date.now() + 20_000
              let entry = storage.sessions.get(admitted.sessionId)!
              while (Date.now() < deadline && entry.session.runs[0].status === 'running') {
                await new Promise((resolveWait) => setTimeout(resolveWait, 100))
                entry = storage.sessions.get(admitted.sessionId)!
              }
              const finished = entry.session.runs[0]
              server.close()
              if (finished.status !== 'completed') throw new Error('Run did not finish: ' + finished.status)
              if (finished.id !== admitted.runId) throw new Error('Run identity changed after admission')
              const replyText = finished.reply.contentParts
                .filter((part) => part.type === 'text')
                .map((part) => (part as { text: string }).text)
                .join('')
              if (replyText !== 'main-host reply survived') throw new Error('Unexpected streamed reply: ' + replyText)
              if (JSON.stringify(entry).includes('sentinel-probe-key')) {
                throw new Error('Persisted run events leaked the provider credential')
              }
              if (JSON.stringify(admitted).includes('sentinel-probe-key')) {
                throw new Error('IPC admission payload leaked the provider credential')
              }
              // The terminal checkpoint and permit release happen just after the
              // status flip; wait out that bounded tail before asserting the drain.
              const drainDeadline = Date.now() + 5_000
              while (Date.now() < drainDeadline && hasActiveRuns()) {
                await new Promise((resolveWait) => setTimeout(resolveWait, 50))
              }
              if (hasActiveRuns()) throw new Error('The finished run still holds an active slot')
              console.log('VERIFIED_MAIN_RUN_SURVIVES_RENDERER_DESTROY')
              app.quit()
            }

            app.whenReady()
              .then(main)
              .catch((error) => {
                console.error(error instanceof Error ? error.message : String(error))
                app.exit(1)
              })
          `,
        },
        outfile: entry,
        tsconfig: join(root, 'tsconfig.json'),
        bundle: true,
        platform: 'node',
        // Vite defaults plus `.cjs`, matching vitest.config.ts and electron-vite
        // (vendored modules such as src/main/mcp/shell-env.cjs are imported extensionless).
        resolveExtensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
        external: ['electron'],
        logLevel: 'silent',
      })
      await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({ name: 'lumina-basic-chat-probe', main: 'basic-chat-probe.cjs' })
      )
      await writeFile(
        join(directory, 'basic-chat-preload.cjs'),
        `const { contextBridge, ipcRenderer } = require('electron')
         contextBridge.exposeInMainWorld('probeInvoke', (channel, payload) => ipcRenderer.invoke(channel, payload))`
      )
      const electron: unknown = require('electron')
      if (typeof electron !== 'string') throw new Error('Could not resolve the Electron executable.')
      const env = { ...process.env, LUMINA_MAIN_BASIC_CHAT: '1', LUMINA_BASIC_CHAT_PROBE_PROFILE: directory }
      delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
      const result = await run(electron, ['--disable-gpu', `--user-data-dir=${directory}`, directory], {
        env,
        timeout: 45_000,
        windowsHide: true,
      })
      expect(result.stdout).toContain('VERIFIED_MAIN_RUN_SURVIVES_RENDERER_DESTROY')
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    }
  },
  70_000
)
