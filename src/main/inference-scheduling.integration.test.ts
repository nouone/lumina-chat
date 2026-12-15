import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopSettingsAuthority } from './desktop-settings'
import { DesktopCredentialStore } from './desktop-credential-store'
import { retireHistoricalBackups } from './desktop-config-backups'
import { createClient } from '@libsql/client'
import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { createNativeSessionStore, LibSqlSessionDatabase } from './native-session-store'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => unknown>())
const { chatStream, createModel, authority } = vi.hoisted(() => ({
  chatStream: vi.fn(),
  createModel: vi.fn(),
  authority: { current: undefined as DesktopSettingsAuthority | undefined },
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) => handlers.set(channel, handler),
  },
  app: { whenReady: () => Promise.resolve() },
}))
vi.mock('./adapters', () => ({ createModel }))
vi.mock('./store-node', () => {
  const values = new Map<string, unknown>()
  return {
    desktopSettings: {
      read: () => authority.current!.read(),
      readForOperation: () => authority.current!.readForOperation(),
    },
    // The prompt-preparation memory path reads the durable generic store keys.
    store: {
      get: (key: string) => values.get(key),
      set: (key: string, value: unknown) => {
        values.set(key, value)
      },
    },
  }
})
vi.mock('./util', () => ({ getLogger: () => ({ error: vi.fn() }) }))
vi.mock('@/stores/settingsStore', () => ({ settingsStore: {} }))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ error: vi.fn() }) }))

it('shares one provider permit between the renderer adapter and main-host basic chat with the flag on', async () => {
  vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '1')
  const profile = mkdtempSync(join(tmpdir(), 'lumina-settings-admission-'))
  const config = join(profile, 'config.json')
  const historical = join(profile, 'config-backup-2026-12-12T00_00_00.000Z.json')
  writeFileSync(
    config,
    JSON.stringify({ settings: { providers: { shared: { concurrencyLimit: 1, apiKey: 'migration-test-key' } } } })
  )
  writeFileSync(historical, JSON.stringify({ settings: { openaiKey: 'backup-only-key' } }))
  const settings = new DesktopSettingsAuthority(
    {
      read: () => JSON.parse(readFileSync(config, 'utf8')).settings,
      write: (value) => writeFileSync(config, JSON.stringify({ settings: value })),
      isLegacyProfile: () => true,
    },
    new DesktopCredentialStore(profile, {
      isAvailable: () => true,
      encrypt: (value) => Buffer.from(Uint8Array.from(Buffer.from(value), (byte) => byte ^ 83)),
      decrypt: (value) => value.map((byte) => byte ^ 83).toString(),
    })
  )
  authority.current = settings
  expect(settings.read()).toMatchObject({ credentials: { shared: { apiKey: true } } })
  expect(retireHistoricalBackups(config, [historical])).toEqual({ pending: false })
  expect(readFileSync(historical, 'utf8')).not.toContain('backup-only-key')
  const createOwner = () => Object.assign(new EventEmitter(), { mainFrame: {} }) as unknown as WebContents
  let owner: WebContents | undefined = createOwner()
  let sender = owner
  const invoke = async (channel: string, payload: unknown) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`No IPC handler for ${channel}`)
    return await handler({ sender, senderFrame: sender.mainFrame }, structuredClone(payload))
  }
  vi.stubGlobal('window', { electronAPI: { invoke, mainInferenceScheduling: true } })
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  chatStream.mockImplementation(async function* () {
    await gate
    yield { type: 'text-delta', id: 'text', text: 'main-host reply' }
  })

  const { inferenceScheduler, registerInferenceSchedulingHandlers } = await import('./inference-scheduling')
  const { registerBasicChatRunHandlers } = await import('./basic-chat-run-ipc')
  const { startInferenceRequest } = await import('@/packages/inference-scheduling')
  registerInferenceSchedulingHandlers(() => owner)
  const db = new LibSqlSessionDatabase('memory', () => createClient({ url: 'file::memory:' }))
  const store = await createNativeSessionStore(db)
  const hasActiveRuns = registerBasicChatRunHandlers(
    () => owner,
    async () => new BasicChatSessionRows(store.repository, store.rows)
  )
  const enqueue = vi.spyOn(inferenceScheduler, 'enqueue')
  const admissionSettings = settings.readForOperation().settings
  createModel.mockImplementationOnce(async () => {
    // A newer revision arrives while model construction is awaiting dependencies.
    const { epoch, revision } = settings.read()
    settings.commit({
      operation: 'replace',
      expected: { epoch, revision },
      settings: { providers: { shared: { concurrencyLimit: 2 } } },
    })
    return { chatStream }
  })
  const renderer = startInferenceRequest('shared', 'interactive', { sessionKey: 'renderer-session' })

  try {
    await renderer.whenRunning()
    const session = (await invoke(BASIC_CHAT_RUNS.create, { provider: 'shared', modelId: 'test' })) as { id: string }
    const run = await invoke(BASIC_CHAT_RUNS.send, { sessionId: session.id, commandId: randomUUID(), text: 'Hello' })
    expect(run).toMatchObject({ status: 'running' })
    expect(createModel).toHaveBeenCalledWith({ provider: 'shared', modelId: 'test' }, admissionSettings)
    expect(settings.read().settings.providers?.shared?.concurrencyLimit).toBe(2)
    expect(enqueue).toHaveBeenCalledTimes(2)
    const [rendererPermit, mainPermit] = enqueue.mock.results.map(({ value }) => value)
    expect(rendererPermit.status().state).toBe('running')
    expect(mainPermit.status().state).toBe('queued')
    expect(chatStream).not.toHaveBeenCalled()

    renderer.markTerminated()
    await vi.waitFor(() => expect(chatStream).toHaveBeenCalledTimes(1))
    expect(rendererPermit.status().state).toBe('done')
    expect(mainPermit.status().state).toBe('running')

    sender.emit('destroyed')
    owner = undefined
    expect(hasActiveRuns()).toBe(true)
    await expect(invoke(BASIC_CHAT_RUNS.read, session.id)).rejects.toThrow('main application window')
    owner = createOwner()
    sender = owner
    const next = startInferenceRequest('shared', 'judge')
    expect(enqueue.mock.results[2]?.value.status().state).toBe('running')
    finish()
    await next.whenRunning()
    await vi.waitFor(() => expect(mainPermit.status().state).toBe('done'))
    await vi.waitFor(async () =>
      expect(await invoke(BASIC_CHAT_RUNS.read, session.id)).toMatchObject({ runs: [{ status: 'completed' }] })
    )
    next.markTerminated()
    await vi.waitFor(() => expect(enqueue.mock.results[2].value.status().state).toBe('done'))
    // Cancel the main-host run so its controller is no longer in flight; the
    // service then reports no active runs even before the generation unwinds.
    const lingering = (await invoke(BASIC_CHAT_RUNS.read, session.id)) as { runs: { id: string }[] }
    for (const run of lingering.runs) await invoke(BASIC_CHAT_RUNS.cancel, run.id)
  } finally {
    authority.current = undefined
    rmSync(profile, { recursive: true, force: true })
    finish()
    owner?.emit('destroyed')
    await vi.waitFor(() => expect(hasActiveRuns()).toBe(false))
    db.close()
    enqueue.mockRestore()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})

it('registers no main-host basic-chat handlers, including request-steer, when the flag is off', async () => {
  handlers.clear()
  vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '')
  vi.resetModules()
  try {
    const { registerBasicChatRunHandlers } = await import('./basic-chat-run-ipc')
    const hasActiveRuns = registerBasicChatRunHandlers(() => undefined)
    expect(hasActiveRuns()).toBe(false)
    expect(Array.from(handlers.keys())).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})
