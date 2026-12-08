/**
 * IPC wiring for Programmatic Tool Calling.
 *
 * The renderer starts an execution with `sandbox:ptc-exec`, answers tool calls
 * with `sandbox:ptc-bridge-response`, re-attaches after an approval with
 * `sandbox:ptc-attach`, and cancels with `sandbox:ptc-cancel`. Execution itself
 * lives in a dedicated worker OS process managed by PtcSupervisor; main only
 * hosts the supervisor, relays bridge traffic to the renderer window, and keeps
 * the execution log on disk.
 */

import { type BrowserWindow, ipcMain } from 'electron'
import type { PtcBridgeResponse, PtcCancelParams, PtcExecOutcome, PtcExecParams } from '../../shared/ptc/protocol'
import { getLogger } from '../util'
import { PtcSupervisor } from './ptc-supervisor'

const log = getLogger('sandbox:ptc-ipc')

export function resolvePtcWorkerPath(appPath: string, isPackaged: boolean, resourcesPath: string): string {
  // Packaged: assets/** is copied verbatim to resources/assets by extraResources.
  // Dev: the repo root is the app path and assets/ptc sits right there.
  const root = isPackaged ? resourcesPath : appPath
  return `${root.replace(/[\\/]+$/, '')}/assets/ptc/ptc-worker.mjs`
}

export function createPtcSupervisor(
  getAppPath: () => string,
  isPackaged: boolean,
  getResourcesPath: () => string
): PtcSupervisor {
  return new PtcSupervisor({
    resolveWorkerPath: () => resolvePtcWorkerPath(getAppPath(), isPackaged, getResourcesPath()),
  })
}

export function registerPtcIPCHandlers(getWindow: () => BrowserWindow | null, supervisor: PtcSupervisor): void {
  const assertMainFrame = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean => {
    const window = getWindow()
    return Boolean(window && !window.isDestroyed() && event.sender === window.webContents)
  }

  ipcMain.on('sandbox:ptc-bridge-response', (event, message: { callId: string; response: PtcBridgeResponse }) => {
    if (!assertMainFrame(event)) return
    supervisor.respondBridge(message?.callId, message.response)
  })

  ipcMain.on('sandbox:ptc-bridge-resume', (event, message: { callId: string; response: PtcBridgeResponse }) => {
    if (!assertMainFrame(event)) return
    supervisor.resumeBridgedCall(message?.callId, message.response)
  })

  ipcMain.handle('sandbox:ptc-exec', async (event, params: PtcExecParams): Promise<PtcExecOutcome> => {
    if (!assertMainFrame(event)) return unavailable()
    const window = getWindow()
    if (!window || window.isDestroyed()) return unavailable()
    if (typeof params?.code !== 'string' || !params.code.trim()) {
      return {
        status: 'error',
        error: 'code must be a non-empty string',
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }
    }
    if (typeof params.executionId !== 'string' || !params.executionId) {
      return {
        status: 'error',
        error: 'executionId is required',
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }
    }

    const webContents = window.webContents
    const outcome = await supervisor.start(params, {
      onBridgeRequest: (request) => {
        try {
          webContents.send('sandbox:ptc-bridge-request', request)
        } catch (error: unknown) {
          log.error('failed to relay bridge request', error)
        }
      },
    })
    log.debug(`ptc-exec ${params.executionId} ${outcome.status}`)
    return outcome
  })

  ipcMain.handle('sandbox:ptc-attach', async (event, params: { executionId: string }): Promise<PtcExecOutcome> => {
    if (!assertMainFrame(event)) return unavailable()
    if (typeof params?.executionId !== 'string') return unavailable()
    return supervisor.attach(params.executionId)
  })

  ipcMain.handle('sandbox:ptc-cancel', (event, params: PtcCancelParams) => {
    if (!assertMainFrame(event)) return { cancelled: false }
    return { cancelled: supervisor.cancel(params?.executionId) }
  })

  log.info('PTC IPC handlers registered')
}

function unavailable(): PtcExecOutcome {
  return {
    status: 'error',
    error: 'Programmatic tool calling is not available in this window',
    consoleOutput: '',
    consoleTruncated: false,
    usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
  }
}
