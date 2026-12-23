import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, clipboard, ipcMain, shell, type BrowserWindow } from 'electron'
import log from 'electron-log/main'
import { LOCAL_API_CHANNELS } from '../../shared/local-chat-api'
import type { LocalApiClient, LocalChatCall, LocalChatResult } from '../../shared/local-chat-api'
import type { BasicChatQueueState } from '../../shared/basic-chat-runs'
import { getMainBasicChatEventHub } from '../basic-chat-event-hub'
import { getMainBasicChatGateway, type BasicChatRunGateway } from '../basic-chat-run-gateway'
import { startLocalChatApi } from './server'
import { createWebPush, type WebPush } from './web-push'

let localChatPush: WebPush | undefined
/** Phone push (Web Push): VAPID keys and subscriptions live in the profile folder. */
export function getLocalChatPush(): WebPush {
  localChatPush ??= createWebPush({
    file: path.join(app.getPath('userData'), 'web-push.json'),
    log: (message) => log.info(message),
  })
  return localChatPush
}
import { createLocalApiManager } from './manager'

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Slice 7j: run operations served directly from the main-host gateway, with no
 * renderer window. Returns undefined for actions that are still renderer-only
 * (chat creation, web-search toggle, attachments, speech/ASR, and send until
 * the send-parity pass), which keep the existing renderer bridge.
 */
async function dispatchMain(
  gateway: BasicChatRunGateway,
  call: LocalChatCall,
  client: LocalApiClient
): Promise<LocalChatResult | undefined> {
  const guarded = async (run: () => Promise<LocalChatResult>): Promise<LocalChatResult> => {
    try {
      return await run()
    } catch (error) {
      const message = errorMessage(error)
      if (/does not exist/i.test(message)) return { status: 404, body: { error: message } }
      return { status: 500, body: { error: message } }
    }
  }
  const chatId = call.chatId
  switch (call.action) {
    case 'list':
      return await guarded(() => gateway.list({ cursor: call.cursor, limit: call.limit }))
    case 'read':
      if (!chatId) return { status: 400, body: { error: 'chatId required' } }
      return await guarded(() => gateway.readChat({ chatId, cursor: call.cursor, limit: call.limit }))
    case 'approvals':
      if (!chatId) return { status: 400, body: { error: 'chatId required' } }
      return await guarded(async () => ({ status: 200, body: { approvals: await gateway.readApprovals(chatId) } }))
    case 'answer-approval': {
      const requestId = call.approvalRequestId
      const decision = call.decision
      if (!chatId || !requestId) return { status: 400, body: { error: 'chatId and requestId required' } }
      if (decision !== 'approve' && decision !== 'deny') {
        return { status: 400, body: { error: 'decision must be approve or deny' } }
      }
      return await guarded(async () => {
        const outcome = (await gateway.answerApproval(
          { sessionId: chatId, requestId, decision },
          client.id
        )) as { status: string; request?: unknown; reason?: string }
        const body = {
          status: outcome.status,
          ...(outcome.request !== undefined ? { request: outcome.request } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        }
        if (outcome.status === 'conflict') return { status: 409, body }
        if (outcome.status === 'expired') return { status: 410, body }
        return { status: 200, body }
      })
    }
    case 'stop':
      if (!chatId) return { status: 400, body: { error: 'chatId required' } }
      return await guarded(async () => ({ status: 200, body: { stopped: await gateway.cancelSession(chatId) } }))
    case 'steer':
      if (!chatId) return { status: 400, body: { error: 'chatId required' } }
      return await guarded(async () => {
        const queue = (await gateway.readQueue(chatId)) as BasicChatQueueState
        const candidate = queue.pausedReason
          ? undefined
          : queue.entries.find((entry) => entry.kind === 'message' && !entry.inFlight)
        const requested = candidate
          ? ((await gateway.requestSteer({ sessionId: chatId, entryId: candidate.id })) as boolean)
          : false
        return requested
          ? { status: 200, body: { steered: true } }
          : { status: 409, body: { error: 'No queue item can steer right now (model may not support steering).' } }
      })
    default:
      return undefined
  }
}

/**
 * The HTTP API dispatches run operations to the main-host gateway when it is
 * installed (flag on); renderer-only actions keep the IPC bridge, and with the
 * flag off every call takes the renderer path unchanged.
 */
let sharedDispatch: ((call: LocalChatCall, client: LocalApiClient) => Promise<LocalChatResult>) | undefined
let sharedReady = false
const readyWaiters = new Set<() => void>()

/**
 * The phone/HTTP dispatch for in-app callers (the scheduler). Waits for the desktop chat
 * controller after launch instead of failing with 503.
 */
export async function dispatchLocalChat(call: LocalChatCall, client: LocalApiClient): Promise<LocalChatResult> {
  if (!sharedReady) {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        readyWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(() => {
        readyWaiters.delete(done)
        reject(new Error('Desktop chat controller is not ready'))
      }, 120_000)
      readyWaiters.add(done)
    })
  }
  if (!sharedDispatch) throw new Error('Desktop chat controller is not ready')
  return sharedDispatch(call, client)
}

export function registerLocalChatApi(getWindow: () => BrowserWindow | null) {
  let ready = false
  const setReady = (value: boolean) => {
    ready = value
    sharedReady = value
    if (value) for (const waiter of [...readyWaiters]) waiter()
  }
  const pending = new Map<string, { resolve: (value: LocalChatResult) => void; timer: ReturnType<typeof setTimeout> }>()
  ipcMain.on('wao-api:ready', (event) => {
    if (event.sender === getWindow()?.webContents && event.senderFrame === getWindow()?.webContents.mainFrame) {
      setReady(true)
      console.info('[Wao API] Desktop controller ready')
    }
  })
  ipcMain.on('wao-api:response', (event, id: string, result: LocalChatResult) => {
    if (event.sender !== getWindow()?.webContents || event.senderFrame !== getWindow()?.webContents.mainFrame) return
    const request = pending.get(id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(id)
    request.resolve(result)
  })
  const dispatchRenderer = (call: LocalChatCall) =>
    new Promise<LocalChatResult>((resolve) => {
      const window = getWindow()
      if (!ready || !window || window.isDestroyed()) {
        resolve({ status: 503, body: { error: 'Desktop chat controller is not ready' } })
        return
      }
      if (pending.size >= 32) {
        resolve({ status: 429, body: { error: 'Too many pending API requests' } })
        return
      }
      const id = randomUUID()
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({
          status: 504,
          body: { error: 'Desktop request timed out; check conversation before retrying a send' },
        })
      }, call.action === 'speech' ? 120000 : 15000)
      pending.set(id, { resolve, timer })
      window.webContents.send('wao-api:request', { id, call })
    })
  const dispatch = async (call: LocalChatCall, client: LocalApiClient): Promise<LocalChatResult> => {
    const gateway = getMainBasicChatGateway()
    if (gateway) {
      const handled = await dispatchMain(gateway, call, client)
      if (handled) return handled
    }
    return await dispatchRenderer(call)
  }
  sharedDispatch = dispatch
  const profile = app.getPath('userData')
  const tokenPath = path.join(profile, 'local-api-token.txt')
  const preferencesPath = path.join(profile, 'local-api-settings.json')
  let saved: { enabled?: boolean; port?: number; publicOrigin?: string; lanAddress?: string } = {}
  let token = process.env.WAO_API_TOKEN || ''
  try {
    saved = JSON.parse(fs.readFileSync(preferencesPath, 'utf8')) || {}
  } catch {}
  if (!token) {
    try {
      token = fs.readFileSync(tokenPath, 'utf8').trim()
    } catch {}
  }
  const writePrivateFile = (target: string, value: string) => {
    const temporary = target + '.tmp'
    fs.writeFileSync(temporary, value, { mode: 0o600 })
    fs.renameSync(temporary, target)
  }
  const resolveVoiceStream = (): { binPath: string; modelDir: string; port?: number } | null => {
    const raw = process.env.WAO_ASR_STREAM?.trim()
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as { binPath?: unknown; modelDir?: unknown; port?: unknown }
      if (typeof parsed.binPath === 'string' && typeof parsed.modelDir === 'string') {
        return {
          binPath: parsed.binPath,
          modelDir: parsed.modelDir,
          ...(Number.isInteger(parsed.port) ? { port: parsed.port as number } : {}),
        }
      }
    } catch {
      log.warn('[Wao API] WAO_ASR_STREAM is not valid JSON; streaming voice off')
    }
    return null
  }
  const manager = createLocalApiManager({
    preferences: {
      enabled: process.env.WAO_API_ENABLED === undefined ? saved.enabled === true : process.env.WAO_API_ENABLED === '1',
      port: Number(process.env.WAO_API_PORT || (Number.isInteger(saved.port) ? saved.port : 8085)),
      ...(typeof saved.publicOrigin === 'string' ? { publicOrigin: saved.publicOrigin } : {}),
      ...(typeof saved.lanAddress === 'string' ? { lanAddress: saved.lanAddress } : {}),
    },
    token,
    saveToken: (value) => writePrivateFile(tokenPath, value),
    savePreferences: (value) => writePrivateFile(preferencesPath, JSON.stringify(value)),
    start: async (port, activeToken, publicOrigin, lanAddress) => {
      const server = await startLocalChatApi({
        port,
        token: activeToken,
        dispatch,
        publicOrigin,
        lanAddress,
        events: getMainBasicChatEventHub(),
        push: getLocalChatPush(),
        // Streaming voice (the web page's dumb-pipe mode): configured via
        // WAO_ASR_STREAM='{"binPath":"...exe","modelDir":"..."}' in the
        // launch environment (C:\ProgramData\wao-launch.cmd on this host).
        // Unset = page keeps the legacy whole-utterance HTTP transcription.
        voiceStream: resolveVoiceStream(),
        // The snapshot poll loop must not stack reads onto an already-busy
        // renderer: during generation its main thread is rendering the stream,
        // and 4 polls/second of a 100-message window competed with it (field:
        // web page updates arrived in bursts and dragged the desktop).
        rendererBusy: () => pending.size >= 8,
      })
      console.info(`[Wao API] http://127.0.0.1:${server.port}`)
      if (server.lanError) log.warn(`[Wao API] ${server.lanError}`)
      return server
    },
  })
  const assertMainFrame = (event: Electron.IpcMainInvokeEvent) => {
    const window = getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('Local API settings are available only in the desktop window.')
  }
  ipcMain.handle(LOCAL_API_CHANNELS.status, (event) => {
    assertMainFrame(event)
    return manager.status()
  })
  ipcMain.handle(LOCAL_API_CHANNELS.configure, (event, preferences) => {
    assertMainFrame(event)
    return manager.configure(preferences)
  })
  ipcMain.handle(LOCAL_API_CHANNELS.rotateToken, (event) => {
    assertMainFrame(event)
    return manager.rotateToken()
  })
  ipcMain.handle(LOCAL_API_CHANNELS.copyToken, (event) => {
    assertMainFrame(event)
    const value = manager.getToken()
    if (value.length < 32) throw new Error('Generate a token first.')
    clipboard.writeText(value)
  })
  ipcMain.handle(LOCAL_API_CHANNELS.openBrowser, async (event) => {
    assertMainFrame(event)
    return shell.openExternal(await manager.browserUrl())
  })
  ipcMain.handle(LOCAL_API_CHANNELS.pairPhone, (event) => {
    assertMainFrame(event)
    return manager.pairPhone()
  })
  app.once('before-quit', () => {
    void manager.close()
  })
  return async () => {
    getWindow()?.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      // Iframes and hash navigation must not invalidate the initialized chat controller.
      if (isMainFrame && !isInPlace) setReady(false)
    })
    const state = await manager.start()
    if (state.error) console.error('[Wao API]', state.error)
    return state
  }
}
