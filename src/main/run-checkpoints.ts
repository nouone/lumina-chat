import { ipcMain, type WebContents } from 'electron'
import { RUN_FILE_CHANGES_CHANNEL, RUN_REWIND_CHANNEL } from '@shared/run-checkpoints'
import { listRunFileChanges, rewindRun } from './sandbox/manager'

// Whole-run file checkpoint queries. Same main-window-only sender check as the safety lists.
export function registerRunCheckpointHandlers(getOwner: () => WebContents | undefined): void {
  function authorize(event: Electron.IpcMainInvokeEvent) {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) throw new Error('Run checkpoints are only available to the main application window.')
  }
  const runIdOf = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw) throw new Error('Invalid run id.')
    return raw
  }
  ipcMain.handle(RUN_FILE_CHANGES_CHANNEL, async (event, raw: unknown) => {
    authorize(event)
    return listRunFileChanges(runIdOf(raw))
  })
  ipcMain.handle(RUN_REWIND_CHANNEL, async (event, raw: unknown) => {
    authorize(event)
    return rewindRun(runIdOf(raw))
  })
}