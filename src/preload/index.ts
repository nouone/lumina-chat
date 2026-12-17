// Disable no-unused-vars, broken for spread args
/* eslint no-unused-vars: off */
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  type BasicChatStorageRequest,
  basicChatImagePaintProgress,
  basicChatRunMirror,
  basicChatCompactionMirror,
  basicChatApprovalMirror,
  basicChatJudgeMirror,
  basicChatToolProgress,
  basicChatReplyStream,
  basicChatStorageArgument,
  basicChatStorageReady,
  basicChatStorageRequest,
  basicChatStorageResponse,
} from 'src/shared/basic-chat-runs'
import { DESKTOP_SETTINGS } from 'src/shared/desktop-settings'
import type { ElectronIPC } from 'src/shared/electron-types'
import { MAIN_SCHEDULER_ARGUMENT } from 'src/shared/inference/desktop-scheduler'
import { NATIVE_SESSION_ARGUMENT, NATIVE_SESSION_EVENT } from 'src/shared/native-sessions'
import { MODEL_CONNECTION_PROGRESS } from 'src/shared/provider-connection'
import { TERMINAL_CHANNELS } from 'src/shared/terminal'

// export type Channels = 'ipc-example';

function createListener<T extends unknown[]>(channel: string) {
  return (callback: (...args: T) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ...args: T) => callback(...args)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  }
}

function addMcpStdioTransportEventListener<Args extends unknown[]>(
  transportId: string,
  event: string,
  callback?: (...args: Args) => void
) {
  const channel = `mcp:stdio-transport:${transportId}:${event}`
  const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => {
    callback?.(...(args as Args))
  }
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

// Deep links can arrive while the renderer is still bootstrapping. Hold the latest one until
// the app subscribes so a link that launched the app is not dropped.
let navigateCallback: ((path: string) => void) | undefined
let pendingNavigation: string | undefined
ipcRenderer.on('navigate-to', (_event, path: string) => {
  if (navigateCallback) {
    navigateCallback(path)
  } else {
    pendingNavigation = path
  }
})

const electronHandler: ElectronIPC = {
  invoke: ipcRenderer.invoke,
  onDesktopSettingsChanged: createListener(DESKTOP_SETTINGS.changed),
  onModelConnectionProgress: createListener(MODEL_CONNECTION_PROGRESS),
  nativeSessionStorage: process.argv.includes(NATIVE_SESSION_ARGUMENT),
  onNativeSessionEvent: createListener(NATIVE_SESSION_EVENT),
  mainInferenceScheduling: process.argv.includes(MAIN_SCHEDULER_ARGUMENT),
  onImagePaintProgress: createListener(basicChatImagePaintProgress),
  onBasicChatCompactionMirror: createListener(basicChatCompactionMirror),
  onBasicChatRunMirror: createListener(basicChatRunMirror),
  onBasicChatApprovalMirror: createListener(basicChatApprovalMirror),
  onBasicChatJudgeMirror: createListener(basicChatJudgeMirror),
  onBasicChatToolProgress: createListener(basicChatToolProgress),
  onBasicChatReplyStream: createListener(basicChatReplyStream),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  onSystemThemeChange: (callback: () => void) => {
    ipcRenderer.on('system-theme-updated', callback)
    return () => ipcRenderer.off('system-theme-updated', callback)
  },
  onWindowMaximizedChanged: (callback: (_: Electron.IpcRendererEvent, windowMaximized: boolean) => void) => {
    ipcRenderer.on('window:maximized-changed', callback)
    return () => ipcRenderer.off('window:maximized-changed', callback)
  },
  onWindowFocused: (callback: (_: Electron.IpcRendererEvent) => void) => {
    ipcRenderer.on('window:focused', callback)
    return () => ipcRenderer.off('window:focused', callback)
  },
  onTaskCloseRequest: createListener('task-operation:close-requested'),
  onAppShutdown: createListener('app:shutdown'),
  onRunQuitRequest: createListener('runs:quit-requested'),
  onRunOpenRequest: createListener('runs:open'),
  onWindowShow: (callback: () => void) => {
    ipcRenderer.on('window-show', callback)
    return () => ipcRenderer.off('window-show', callback)
  },
  onUpdateDownloaded: (callback: () => void) => {
    ipcRenderer.on('update-downloaded', callback)
    return () => ipcRenderer.off('update-downloaded', callback)
  },
  addMcpStdioTransportEventListener,
  onLocalChatApiRequest: (handler) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      request: import('../shared/local-chat-api').LocalChatEnvelope
    ) => {
      void handler(request.call)
        .then((result) => ipcRenderer.send('wao-api:response', request.id, result))
        .catch(() =>
          ipcRenderer.send('wao-api:response', request.id, { status: 500, body: { error: 'Desktop handler failed' } })
        )
    }
    ipcRenderer.on('wao-api:request', listener)
    ipcRenderer.send('wao-api:ready')
    return () => ipcRenderer.removeListener('wao-api:request', listener)
  },
  onNavigate: (callback: (path: string) => void) => {
    navigateCallback = callback
    if (pendingNavigation !== undefined) {
      const path = pendingNavigation
      pendingNavigation = undefined
      callback(path)
    }
    return () => {
      if (navigateCallback === callback) {
        navigateCallback = undefined
      }
    }
  },
  onSkillsBuiltinUpdated: createListener('skills:builtin-updated'),
  onBrowserRequestBlocked: createListener('built-in-browser:blocked-request'),
  onBuiltInBrowserTabs: createListener('built-in-browser:tabs'),
  onPtcBridgeRequest: createListener('sandbox:ptc-bridge-request'),
  sendPtcBridgeResponse: (message) => {
    ipcRenderer.send('sandbox:ptc-bridge-response', message)
  },
  sendPtcBridgeResume: (message) => {
    ipcRenderer.send('sandbox:ptc-bridge-resume', message)
  },

  terminal: {
    create: (payload) => ipcRenderer.invoke(TERMINAL_CHANNELS.create, payload),
    write: (payload) => ipcRenderer.invoke(TERMINAL_CHANNELS.write, payload),
    resize: (payload) => ipcRenderer.invoke(TERMINAL_CHANNELS.resize, payload),
    rename: (payload) => ipcRenderer.invoke(TERMINAL_CHANNELS.rename, payload),
    kill: (payload) => ipcRenderer.invoke(TERMINAL_CHANNELS.kill, payload),
    list: () => ipcRenderer.invoke(TERMINAL_CHANNELS.list),
    onData: createListener(TERMINAL_CHANNELS.data),
    onExit: createListener(TERMINAL_CHANNELS.exit),
  },

  // Auto-updater events
  onUpdaterChecking: createListener('updater:checking'),
  onUpdaterAvailable: createListener('updater:available'),
  onUpdaterNotAvailable: createListener('updater:not-available'),
  onUpdaterProgress: createListener('updater:progress'),
  onUpdaterDownloaded: createListener('updater:downloaded'),
  onUpdaterError: createListener('updater:error'),
}

if (process.argv.includes(basicChatStorageArgument)) {
  contextBridge.exposeInMainWorld('electronAPI', {})
  contextBridge.exposeInMainWorld(
    'serveBasicChatStorage',
    (handle: (request: BasicChatStorageRequest) => Promise<unknown>) => {
      ipcRenderer.on(basicChatStorageRequest, async (_event, id: number, request: BasicChatStorageRequest) => {
        try {
          ipcRenderer.send(basicChatStorageResponse, id, { ok: true, value: await handle(request) })
        } catch (error) {
          ipcRenderer.send(basicChatStorageResponse, id, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
      ipcRenderer.send(basicChatStorageReady)
    }
  )
} else {
  contextBridge.exposeInMainWorld('electronAPI', electronHandler)
}
