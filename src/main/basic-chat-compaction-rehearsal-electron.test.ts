// Slice 7d pass 4: cutover rehearsal. Real Electron processes, real 7b durable
// storage (SQLite under the probe profile) and real recovery, exercising the
// acceptance list items that mocking cannot answer: crash mid-summary, restart
// after compaction (no immediate re-trigger) and two simultaneous clients.
// Items 1-3 and 7 (automatic threshold trigger, manual with custom prompt,
// busy-session queueing, budget reservation accounting) keep their real
// coverage in basic-chat-compaction.test.ts, which this rehearsal runs alongside.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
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
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InferenceScheduler } from './src/shared/inference/local-scheduler'
import { BasicChatRunService } from './src/main/basic-chat-run-service'
import { openBasicChatStorage } from './src/main/basic-chat-session-storage'
import type { BasicChatInferenceReservation } from './src/shared/basic-chat-runs'
import type { ModelStreamPart } from './src/shared/models/types'
import type { ModelMessage } from 'ai'
import type { Settings } from './src/shared/types'

const role = process.env.LUMINA_PROBE_ROLE ?? 'auto'
const profile = process.env.LUMINA_BASIC_CHAT_PROBE_PROFILE!
const marker = join(profile, 'crash-marker')
const sessionFile = join(profile, 'session-id')
const crashSessionFile = join(profile, 'crash-session-id')
const priorSession = (): string => readFileSync(sessionFile, 'utf8')
const priorCrashSession = (): string => readFileSync(crashSessionFile, 'utf8')

// Small context window so one long message crosses the compaction threshold.
const globalSettings = {
  compactionThreshold: 0.4,
  autoCompaction: true,
  language: 'en',
  defaultChatModel: { provider: 'openai', modelId: 'probe-model' },
  providers: { openai: { models: [{ modelId: 'probe-model', contextWindow: 1000 }] } },
} as unknown as Settings

const isSummary = (prompt: ModelMessage[]): boolean => {
  const last = prompt.at(-1)
  return typeof last?.content === 'string' && (last.content.includes('handoff') || last.content.includes('Crash rehearsal'))
}

// The summary streams slowly so a kill or a second client lands mid-stream.
async function* chatStream(prompt: ModelMessage[]): AsyncGenerator<ModelStreamPart> {
  if (isSummary(prompt)) {
    for (let i = 0; i < 60; i++) {
      yield { type: 'text-delta', id: 's', text: 'summary chunk ' }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    return
  }
  yield { type: 'text-delta', id: 't', text: 'ok' }
}

const settle = async (service: BasicChatRunService, sessionId: string): Promise<void> => {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const read = await service.read(sessionId)
    if (read && read.runs.length > 0 && read.runs.every((entry) => entry.status === 'completed')) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error('Run did not settle')
}

async function main(): Promise<void> {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.on('window-all-closed', () => {})
  const storage = await openBasicChatStorage()
  const resolveProvider = async () => ({ model: { chatStream, paint: async () => [] }, concurrency: 1 })
  const report = (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
  }

  if (role === 'auto') {
    const service = new BasicChatRunService(storage, new InferenceScheduler(), resolveProvider, report, undefined, undefined, () => globalSettings)
    const session = await service.create({ provider: 'openai', modelId: 'probe-model' })
    writeFileSync(sessionFile, session.id)
    await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'x'.repeat(5000) })
    await settle(service, session.id)
    // Second send crosses the threshold: admission runs the automatic summary
    // and only then admits the send.
    await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'follow-up' })
    await settle(service, session.id)
    const read = await storage.read(session.id)
    const summaries = read?.messages.filter((message) => message.isSummary) ?? []
    if (read?.session.compaction?.status !== 'completed') throw new Error('Automatic compaction did not complete')
    if (summaries.length !== 1) throw new Error('Expected exactly one summary, got ' + summaries.length)
    if (!read?.settings.compactionBaseline) throw new Error('Compaction baseline was not persisted')
    console.log('VERIFIED_AUTO_THRESHOLD')
  }

  if (role === 'crash') {
    const service = new BasicChatRunService(storage, new InferenceScheduler(), resolveProvider, report, undefined, undefined, () => globalSettings)
    const session = await service.create({ provider: 'openai', modelId: 'probe-model' })
    writeFileSync(crashSessionFile, session.id)
    await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'x'.repeat(5000) })
    await settle(service, session.id)
    writeFileSync(marker, 'compacting')
    await service.compact({ sessionId: session.id, kind: 'manual', prompt: 'Crash rehearsal' })
    console.log('VERIFIED_CRASH_UNEXPECTED_COMPLETION')
  }

  if (role === 'recover') {
    // openBasicChatStorage runs the real recovery over the durable rows.
    const read = await storage.read(priorCrashSession())
    const compaction = read?.session.compaction
    if (!compaction) throw new Error('Crashed compaction left no durable state')
    if (compaction.status !== 'failed') throw new Error('Interrupted compaction did not resolve to failed: ' + compaction.status)
    if (compaction.error !== 'Compaction interrupted') throw new Error('Unexpected recovery error: ' + String(compaction.error))
    if (compaction.retryPrompt !== 'Crash rehearsal') throw new Error('Retry prompt was lost')
    if (read?.messages.some((message) => message.generating)) throw new Error('Orphaned generating flag after crash')
    console.log('VERIFIED_CRASH_RECOVERY')
  }

  if (role === 'no-retrigger') {
    const sessionId = priorSession()
    const before = await storage.read(sessionId)
    const priorId = before?.session.compaction?.id
    const service = new BasicChatRunService(storage, new InferenceScheduler(), resolveProvider, report, undefined, undefined, () => globalSettings)
    await service.send({ sessionId, commandId: randomUUID(), text: 'after restart' })
    await settle(service, sessionId)
    const after = await storage.read(sessionId)
    if (after?.session.compaction?.id !== priorId) throw new Error('A completed compaction re-triggered after restart')
    if ((after?.messages.filter((message) => message.isSummary) ?? []).length !== 1) throw new Error('Restart produced a second summary')
    console.log('VERIFIED_NO_RETRIGGER')
  }

  if (role === 'two-clients') {
    const charges: string[] = []
    const reservation: BasicChatInferenceReservation = {
      reserveInference: async (_key, requestId) => {
        charges.push(requestId)
        return { allowed: true }
      },
      reconcileInference: async () => {},
    }
    const service = new BasicChatRunService(storage, new InferenceScheduler(), resolveProvider, report, undefined, undefined, () => globalSettings, undefined, reservation)
    const session = await service.create({ provider: 'openai', modelId: 'probe-model' })
    await service.send({ sessionId: session.id, commandId: randomUUID(), text: 'x'.repeat(5000) })
    await settle(service, session.id)
    // Two clients trigger compaction for the same session at the same moment.
    // The second trigger must land while the first summary still streams: it is
    // queued durably instead of running a second summary, and the drain delivers
    // it after the first settles (one summary write, one reservation).
    const [first, second] = await Promise.all([
      service.compact({ sessionId: session.id, kind: 'manual', commandId: randomUUID() }),
      new Promise((resolveWait) => setTimeout(() => resolveWait(undefined), 250)).then(() =>
        service.compact({ sessionId: session.id, kind: 'manual', commandId: randomUUID() })
      ),
    ])
    if (second.status !== 'queued') throw new Error('Second client was not queued: ' + JSON.stringify(second))
    const read = await storage.read(session.id)
    if ((read?.messages.filter((message) => message.isSummary) ?? []).length !== 1) throw new Error('Duplicate summary writes')
    if (charges.length !== 1) throw new Error('Expected one reservation, got ' + charges.length)
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && (await storage.readQueuedCompactions(session.id)).length > 0) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    if ((await storage.readQueuedCompactions(session.id)).length !== 0) throw new Error('Queued compaction never drained')
    if ((await storage.read(session.id))?.messages.filter((message) => message.isSummary).length !== 1) throw new Error('Drain wrote a second summary')
    console.log('VERIFIED_TWO_CLIENTS')
  }

  app.quit()
}

app.whenReady()
  .then(main)
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    app.exit(1)
  })
`

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'rehearses crash, restart and two-client compaction acceptance in real electron processes',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lumina-compaction-rehearsal-'))
    const entry = join(directory, 'rehearsal-probe.cjs')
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
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'lumina-compaction-rehearsal', main: 'rehearsal-probe.cjs' }))
      // The external libsql binding must resolve from the app root, not the temp profile.
      await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'junction')
      const electron: unknown = require('electron')
      if (typeof electron !== 'string') throw new Error('Could not resolve the Electron executable.')
      const env = {
        ...process.env,
        LUMINA_MAIN_BASIC_CHAT: '1',
        LUMINA_BASIC_CHAT_PROBE_PROFILE: directory,
        // The legacy migration reader loads the built renderer html; dev builds
        // have no out/renderer, so point at the production build in the repo.
        LUMINA_LEGACY_RENDERER_HTML: join(root, 'release/app/dist/renderer/index.html'),
        LUMINA_LEGACY_PRELOAD: join(root, 'out/preload/index.js'),
        LUMINA_LEGACY_READER_DEBUG: '1',
      }
      delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
      const args = ['--disable-gpu', `--user-data-dir=${directory}`, directory]

      const launch = (role: string) =>
        run(electron, args, { env: { ...env, LUMINA_PROBE_ROLE: role }, timeout: 60_000, windowsHide: true })

      // Item 1: automatic threshold trigger on send, with the baseline persisted.
      const auto = await launch('auto')
      expect(auto.stdout).toContain('VERIFIED_AUTO_THRESHOLD')

      // Item 4: crash mid-summary. The child is killed while the summary streams.
      const crash = spawn(electron, [...args, 'crash'], { env: { ...env, LUMINA_PROBE_ROLE: 'crash' }, windowsHide: true })
      const crashLog: string[] = []
      crash.stdout?.on('data', (chunk: Buffer) => crashLog.push(chunk.toString()))
      crash.stderr?.on('data', (chunk: Buffer) => crashLog.push(chunk.toString()))
      const marker = join(directory, 'crash-marker')
      const deadline = Date.now() + 25_000
      while (Date.now() < deadline && !existsSync(marker)) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      }
      if (!existsSync(marker)) throw new Error('Crash child never reached compaction: ' + crashLog.join(''))
      crash.kill()
      await new Promise((resolveWait) => crash.once('exit', resolveWait))

      // Item 5 (crash half): a fresh process recovers the interrupted run.
      const recovered = await launch('recover')
      expect(recovered.stdout).toContain('VERIFIED_CRASH_RECOVERY')

      // Item 5 (re-trigger half): the completed compaction from 'auto' must not
      // re-trigger after a restart.
      const noRetrigger = await launch('no-retrigger')
      expect(noRetrigger.stdout).toContain('VERIFIED_NO_RETRIGGER')

      // Item 6: two clients triggering simultaneously write one summary.
      const twoClients = await launch('two-clients')
      expect(twoClients.stdout).toContain('VERIFIED_TWO_CLIENTS')
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    }
  },
  180_000
)