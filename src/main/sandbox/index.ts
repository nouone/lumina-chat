import { app } from 'electron'
import { cleanupStaleCommandOutputCaptures, configureCommandOutputCaptureRoot } from '../command-output-capture'
import { registerSandboxIPCHandlers } from './ipc-handlers'
import { cleanupStaleSandboxDirs, resetAllSessions } from './manager'
import { stopSandboxHtmlPreviewServer } from './preview-server'
import { createPtcSupervisor, registerPtcIPCHandlers } from './ptc-ipc'
import { configurePtcLogRoot } from './ptc-log'

export function registerSandboxHandlers(getWindow?: () => import('electron').BrowserWindow | null) {
  configureCommandOutputCaptureRoot(app.getPath('userData'))
  configurePtcLogRoot(app.getPath('userData'))
  registerSandboxIPCHandlers()
  if (getWindow) {
    const supervisor = createPtcSupervisor(
      () => app.getAppPath(),
      app.isPackaged,
      () => process.resourcesPath
    )
    registerPtcIPCHandlers(getWindow, supervisor)
    app.on('before-quit', () => supervisor.killAll())
  }
  // Clean up stale sandbox temp directories (older than 7 days) on app startup
  cleanupStaleSandboxDirs()
  cleanupStaleCommandOutputCaptures()
  // Kill running sandbox processes and clean up sessions on app quit
  app.on('before-quit', cleanupSandboxResources)
}

export function cleanupSandboxResources(): void {
  stopSandboxHtmlPreviewServer()
  resetAllSessions()
}
