import { BrowserWindow, app, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  TERMINAL_CHANNELS,
  isValidTerminalCommand,
  isValidTerminalCwd,
  isValidTerminalData,
  isValidTerminalDimensions,
  isValidTerminalId,
  isValidTerminalName,
  type TerminalCreatePayload,
  type TerminalKillPayload,
  type TerminalRenamePayload,
  type TerminalResizePayload,
  type TerminalWritePayload,
} from '../../shared/terminal'
import {
  createTerminal,
  disposeAllTerminals,
  killTerminal,
  listTerminals,
  renameTerminal,
  resizeTerminal,
  writeTerminal,
} from './pty-host'
import { getLogger } from '../util'

const log = getLogger('terminal:ipc-handlers')

/**
 * Every handler is guarded against untrusted senders: only the application window may create,
 * write, resize or kill the terminals. Terminal execution is never exposed to models or agent
 * tools; it belongs to the interactive renderer under the user's direct control.
 */
function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  try {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) return false
    return BrowserWindow.getAllWindows().includes(window)
  } catch {
    return false
  }
}

export function registerTerminalHandlers() {
  ipcMain.handle(
    TERMINAL_CHANNELS.create,
    async (
      event,
      payload: TerminalCreatePayload
    ) => {
      if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
      if (!isValidTerminalId(payload?.id)) return { error: 'Invalid terminal id' }
      if (!isValidTerminalName(payload?.name)) return { error: 'Invalid terminal name' }
      if (payload.cwd !== undefined && !isValidTerminalCwd(payload.cwd)) return { error: 'Invalid working directory' }
      if (payload.command !== undefined && !isValidTerminalCommand(payload.command)) return { error: 'Invalid launch command' }
      try {
        log.debug(`terminal:create id=${payload.id} cwd=${payload.cwd} command=${payload.command ? 'yes' : 'no'}`)
        return { info: createTerminal(payload, event.sender) }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        log.error('terminal:create failed', msg)
        return { error: msg }
      }
    }
  )

  ipcMain.handle(TERMINAL_CHANNELS.write, async (event, payload: TerminalWritePayload) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
    if (!isValidTerminalId(payload?.id)) return { error: 'Invalid terminal id' }
    if (!isValidTerminalData(payload?.data)) return { error: 'Invalid terminal input' }
    return { ok: writeTerminal(payload.id, payload.data) }
  })

  ipcMain.handle(TERMINAL_CHANNELS.resize, async (event, payload: TerminalResizePayload) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
    if (!isValidTerminalId(payload?.id)) return { error: 'Invalid terminal id' }
    if (!isValidTerminalDimensions(payload?.cols, payload?.rows)) return { error: 'Invalid terminal size' }
    return { ok: resizeTerminal(payload.id, payload.cols, payload.rows) }
  })

  ipcMain.handle(TERMINAL_CHANNELS.rename, async (event, payload: TerminalRenamePayload) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
    if (!isValidTerminalId(payload?.id)) return { error: 'Invalid terminal id' }
    if (!isValidTerminalName(payload?.name)) return { error: 'Invalid terminal name' }
    return { ok: renameTerminal(payload.id, payload.name) }
  })

  ipcMain.handle(TERMINAL_CHANNELS.kill, async (event, payload: TerminalKillPayload) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
    if (!isValidTerminalId(payload?.id)) return { error: 'Invalid terminal id' }
    return { ok: killTerminal(payload.id) }
  })

  ipcMain.handle(TERMINAL_CHANNELS.list, async (event) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' }
    return { terminals: listTerminals() }
  })

  app.on('before-quit', () => {
    disposeAllTerminals()
  })
}
