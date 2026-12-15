import { join } from 'node:path'
import {
  type BasicChatStorageRequest,
  basicChatStorageArgument,
  basicChatStorageReady,
  basicChatStorageRequest,
  basicChatStorageResponse,
} from '@shared/basic-chat-runs'
import { app, WebContentsView } from 'electron'
import type { DesktopSessionMigrationInput } from './native-session-migration'

type Response = { ok: true; value: unknown } | { ok: false; error: string }

/** Temporary read-only access to the existing Chromium profile during cutover. */
export async function openLegacySessionReader() {
  const view = new WebContentsView({
    webPreferences: {
      additionalArguments: [basicChatStorageArgument],
      backgroundThrottling: false,
      preload:
        (!app.isPackaged && process.env.LUMINA_LEGACY_PRELOAD) ||
        (app.isPackaged || process.env.CHATBOX_BUILD_TARGET === 'harmony_app'
          ? join(__dirname, '../preload/index.js')
          : join(__dirname, '../../out/preload/index.js')),
    },
  })
  const contents = view.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  if (!app.isPackaged && process.env.LUMINA_LEGACY_READER_DEBUG) {
    contents.on('console-message', (_event, level, message, line, sourceId) =>
      console.error(`[legacy-reader] console(${level}) ${sourceId}:${line} ${message}`)
    )
    contents.on('render-process-gone', (_event, details) =>
      console.error('[legacy-reader] render-process-gone ' + JSON.stringify(details))
    )
    contents.on('did-fail-load', (_event, code, description, url) =>
      console.error(`[legacy-reader] did-fail-load ${code} ${description} ${url}`)
    )
  }

  let sequence = 0
  let stopped = false
  const pending = new Map<number, (response: Response) => void>()
  const stop = () => {
    stopped = true
    for (const receive of pending.values())
      receive({ ok: false, error: 'Legacy session migration reader disconnected' })
    pending.clear()
  }
  contents.once('destroyed', stop)
  contents.once('render-process-gone', stop)
  contents.ipc.on(basicChatStorageResponse, (event, id: number, response: Response) => {
    if (event.senderFrame !== contents.mainFrame) return
    pending.get(id)?.(response)
  })

  async function request<T>(operation: BasicChatStorageRequest): Promise<T> {
    if (stopped) throw new Error('Legacy session migration reader is unavailable')
    const id = ++sequence
    return await new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Legacy session migration reader request timed out'))
      }, 30_000)
      pending.set(id, (response) => {
        clearTimeout(timeout)
        pending.delete(id)
        if (response.ok) resolve(response.value as T)
        else reject(new Error(response.error))
      })
      try {
        view.webContents.send(basicChatStorageRequest, id, operation)
      } catch {
        pending.get(id)?.({ ok: false, error: 'Could not reach basic chat session storage' })
      }
    })
  }

  try {
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () =>
          reject(
            new Error(
              'Legacy session migration reader did not start (destroyed=' +
                contents.isDestroyed() +
                ', url=' +
                contents.getURL() +
                ')'
            )
          ),
        30_000
      )
      contents.ipc.once(basicChatStorageReady, (event) => {
        clearTimeout(timeout)
        if (event.senderFrame === contents.mainFrame) resolve()
        else reject(new Error('Unexpected basic chat session storage frame'))
      })
      contents.once('destroyed', () => {
        clearTimeout(timeout)
        reject(new Error('Legacy session migration reader closed during startup'))
      })
    })
    const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    const loaded = devUrl
      ? contents.loadURL(devUrl)
      : contents.loadFile((!app.isPackaged && process.env.LUMINA_LEGACY_RENDERER_HTML) || join(__dirname, '../renderer/index.html'))
    await Promise.all([ready, loaded])
    return {
      inventory: () => request<string[]>({ type: 'inventory' }),
      read: (sessionId: string) => request<DesktopSessionMigrationInput>({ type: 'read', sessionId }),
      close: () => contents.close(),
    }
  } catch (error) {
    contents.close()
    throw error
  }
}
