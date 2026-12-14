import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createClient } from '@libsql/client'
import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { createNativeSessionStore, LibSqlSessionDatabase } from './native-session-store'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => unknown>())
const chatStream = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) => handlers.set(channel, handler),
  },
  app: { whenReady: () => Promise.resolve() },
}))
vi.mock('./adapters', () => ({ createModel: () => Promise.resolve({ chatStream }) }))
vi.mock('./store-node', () => ({
  getSettings: () => ({ providers: { shared: { concurrencyLimit: 1 } } }),
}))
vi.mock('./util', () => ({ getLogger: () => ({ error: vi.fn() }) }))
vi.mock('@/stores/settingsStore', () => ({ settingsStore: {} }))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ error: vi.fn() }) }))

it('shares one provider permit between the renderer adapter and main-host basic chat with the flag on', async () => {
  vi.stubEnv('LUMINA_MAIN_BASIC_CHAT', '1')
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
  const renderer = startInferenceRequest('shared', 'interactive', { sessionKey: 'renderer-session' })

  try {
    await renderer.whenRunning()
    const session = (await invoke(BASIC_CHAT_RUNS.create, { provider: 'shared', modelId: 'test' })) as { id: string }
    const run = await invoke(BASIC_CHAT_RUNS.send, { sessionId: session.id, commandId: randomUUID(), text: 'Hello' })
    expect(run).toMatchObject({ status: 'running' })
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
    expect(enqueue.mock.results[2]?.value.status().state).toBe('queued')
    finish()
    await next.whenRunning()
    expect(mainPermit.status().state).toBe('done')
    await vi.waitFor(async () =>
      expect(await invoke(BASIC_CHAT_RUNS.read, session.id)).toMatchObject({ runs: [{ status: 'completed' }] })
    )
    next.markTerminated()
    await vi.waitFor(() => expect(enqueue.mock.results[2].value.status().state).toBe('done'))
  } finally {
    finish()
    owner?.emit('destroyed')
    await vi.waitFor(() => expect(hasActiveRuns()).toBe(false))
    db.close()
    enqueue.mockRestore()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
