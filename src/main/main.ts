// Polyfill browser canvas globals (DOMMatrix/Path2D/ImageData) that pdfjs-dist
// references at top level. Must run before any module that loads pdfjs, so keep
// this as the very first import. See pdfjs-globals.ts for details.
import './pdfjs-globals'
import '../shared/install-network-privacy'
import { assertAllowedNetworkUrl, isBlockedVendorUrl } from '../shared/network-privacy'
import { installSessionPrivacy } from './network-privacy'

// Validate QA profile and task isolation before any Electron module can touch userData.
import { CHATBOX_QA_PREFLIGHT } from './qa-preflight'
import './profile'

// Migrate legacy databases before Chromium can remove the old databases directory.
import './legacy-database-migration'
import { getLocalChatPush, registerLocalChatApi } from './local-chat-api/desktop'
import { startScheduledTasks } from './scheduled-tasks-host'
import { registerFileTransferIpc } from './file-transfer-ipc'

/* eslint global-require: off, no-console: off, promise/always-return: off */

/**
 * This module executes inside of electron's main process. You can start
 * electron renderer process from here and communicate with the other processes
 * through IPC.
 *
 * When running `npm run build` or `npm run build:main`, this file is compiled to
 * `./src/main.js` using webpack. This gives us some performance wins.
 */

import fs from 'node:fs'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  screen,
  session,
  shell,
  Tray,
} from 'electron'
import electronDebug from 'electron-debug'
import log from 'electron-log/main'
import os from 'os'
import path from 'path'
// @ts-expect-error - source-map-support doesn't have type definitions
import * as sourceMapSupport from 'source-map-support'
import type { ShortcutSetting } from 'src/shared/types'
import { applyDevLaunchHashToUrl, buildDevLaunchHash, parseDevLaunchOptions } from '../shared/dev-launch'
import type { FileEditRequest } from '../shared/file-edits'
import { KNOWN_LOCAL_PARSER_ERROR_CODES } from '../shared/file-parse-errors'
import { VIEW_IMAGE_MAX_READ_BYTES } from '../shared/tools/view-image'
import {
  formatRunTooltip,
  parseRunQuitChoice,
  parseRunStopNotice,
  parseRunSummary,
  type RunStopNotice,
  type RunSummary,
  runStopNotificationBody,
} from '../shared/run-recovery'
import { flushSentry, sentry } from './adapters/sentry'
import { registerAgentPersonaHandlers } from './agent-persona/ipc-handlers'
import * as analystic from './analystic-node'
import { AppUpdater } from './app-updater'
import * as autoLauncher from './autoLauncher'
import { formatTooLargeFileRead, readRegularFileBytesBounded } from './bounded-file-read'
import { registerBuiltInBrowserHandlers } from './built-in-browser'
import { handleDeepLink } from './deeplinks'
import { registerDesktopDirectRequestHandlers } from './desktop-direct-request'
import { registerSubscriptionHandlers } from './chatgpt-subscription-electron'
import { registerLocalSpeechHandlers } from './local-speech-ipc'
import { registerEsrganHandlers } from './esrgan-upscaler'
import { editTextFile, writeTextFile } from './file-mutations'
import { parseFile } from './file-parser'
import { isQuitForInstallRequested } from './installer-command'
import Locale from './locales'
import * as mcpIpc from './mcp/ipc-stdio-transport'
import { MCP_SERVICE_STATUS } from '@shared/mcp-secrets'
import { McpSecretStore } from './mcp/mcp-secrets'
import { registerMcpSecretHandlers } from './mcp/mcp-secrets-ipc'
import { createMainMcpRuntime } from './mcp/mcp-runtime'
import { desktopCredentialEncryption } from './desktop-credential-encryption'
import MenuBuilder from './menu'
import { registerProviderDiscoveryHandler } from './provider-discovery-ipc'
import { registerProviderConnectionHandler } from './provider-connection-ipc'
import { createDiscoveryDependencies } from './provider-discovery-transport'
import { registerOAuthHandlers } from './oauth'
import * as proxy from './proxy'
import { getMainRuntimePolicy } from './qa-runtime'
import { getQaWindowPlacementMode, resolveQaWindowBounds } from './qa-window'
import { registerSafetyListHandlers } from './safety-list-settings'
import { MAIN_SCHEDULER_ARGUMENT } from '@shared/inference/desktop-scheduler'
import { mainInferenceSchedulingEnabled, registerInferenceSchedulingHandlers } from './inference-scheduling'
import { NATIVE_SESSION_ARGUMENT } from '@shared/native-sessions'
import { registerNativeSessionStorage, usesNativeSessionStorage } from './basic-chat-session-storage'
import { registerBasicChatRunHandlers } from './basic-chat-run-ipc'
import { createApprovalNotifier } from './approval-notification'
import { hasMainBasicChatGateway, mainBasicChatHasPendingWork } from './basic-chat-run-gateway'
import { registerDesktopSettingsHandlers, registerGenericStoreHandlers } from './desktop-settings-ipc'
import { registerMemoryStoreMigrationHandler } from './memory-store-migration'
import { registerRunCheckpointHandlers } from './run-checkpoints'
import { assertDesktopToolPathAllowed } from './desktop-tool-protected-paths'
import { checkFsReadBoundary, checkFsSearchBoundary } from './fs-search-boundary'
import { runRipgrepSearch } from './ripgrep-search'
import { cleanupSandboxResources, registerSandboxHandlers } from './sandbox'
import { registerTerminalHandlers } from './terminal'
import { bufferToArrayBuffer } from './sandbox/read-file-base64'
import { registerSkillsHandlers } from './skills'
import {
  delStoreBlob,
  getConfig,
  getSettings,
  desktopSettings,
  getStoreBlob,
  listStoreBlobKeys,
  setStoreBlob,
  startConfigBackups,
  store,
} from './store-node'
import * as windowState from './window_state'
import { loadWorkspaceInstructions } from './workspace-instructions'

const IS_HARMONY_BUILD = process.env.CHATBOX_BUILD_TARGET === 'harmony_app'
const IS_HARMONY_KB_ENABLED = process.env.CHATBOX_HARMONY_KB_ENABLED === 'true'
const MAIN_RUNTIME_POLICY = getMainRuntimePolicy(process.env, {
  isHarmonyBuild: IS_HARMONY_BUILD,
  isPackaged: app.isPackaged,
})
if (process.platform === 'darwin' && MAIN_RUNTIME_POLICY.isQa) {
  // Must run before ready. Accessory keeps a new Electron process from
  // becoming the frontmost app; showInactive() alone is not enough on macOS.
  app.setActivationPolicy('accessory')
}
const QA_RUNTIME_PATHS = CHATBOX_QA_PREFLIGHT.paths
const QA_LAUNCH_ARGUMENTS = CHATBOX_QA_PREFLIGHT.launchArguments
const DEV_LAUNCH_OPTIONS = parseDevLaunchOptions({
  argv: process.argv,
  env: process.env,
})
const DEV_LAUNCH_HASH = buildDevLaunchHash(DEV_LAUNCH_OPTIONS)

function exitHarmonyApp(): void {
  cleanupSandboxResources()
  app.exit(0)
}

if (QA_RUNTIME_PATHS && QA_LAUNCH_ARGUMENTS && MAIN_RUNTIME_POLICY.qaTaskId) {
  for (const directory of [
    QA_RUNTIME_PATHS.logsDir,
    QA_RUNTIME_PATHS.tempDir,
    QA_RUNTIME_PATHS.sandboxTmpRoot,
    QA_RUNTIME_PATHS.sandboxArtifactsRoot,
  ]) {
    fs.mkdirSync(directory, { recursive: true })
  }

  process.env.CHATBOX_QA_TASK_ROOT = QA_RUNTIME_PATHS.taskRoot
  process.env.TMPDIR = QA_RUNTIME_PATHS.tempDir
  process.env.TMP = QA_RUNTIME_PATHS.tempDir
  process.env.TEMP = QA_RUNTIME_PATHS.tempDir
  app.setPath('temp', QA_RUNTIME_PATHS.tempDir)
  app.setAppLogsPath(QA_RUNTIME_PATHS.logsDir)

  const qaLogPrefix = `[QA:${MAIN_RUNTIME_POLICY.qaTaskId}]`
  log.transports.console.format = `${qaLogPrefix} {h}:{i}:{s}.{ms} › {text}`
  log.transports.file.format = `${qaLogPrefix} [{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}`
  log.transports.file.resolvePathFn = () => QA_RUNTIME_PATHS.mainLogFile
  log.info('QA runtime initialized', {
    cdpPort: QA_LAUNCH_ARGUMENTS.cdpPort,
    taskRoot: QA_RUNTIME_PATHS.taskRoot,
    userDataDir: QA_LAUNCH_ARGUMENTS.userDataDir,
  })
}

function reportMainProcessError(
  error: unknown,
  context: {
    domain: string
    extras?: Record<string, unknown>
    handled: boolean
    operation: string
    priority: 'critical' | 'high' | 'normal'
  }
) {
  // Keep local diagnostics when remote reporting is disabled. Write synchronously
  // because the fatal handler exits immediately after this function returns.
  try {
    const detail = error instanceof Error ? error.stack || error.message : String(error)
    fs.appendFileSync(
      path.join(app.getPath('userData'), 'lite-crash.log'),
      `${new Date().toISOString()} ${context.domain}/${context.operation} ${JSON.stringify(context.extras ?? {})}\n${detail}\n\n`
    )
  } catch {
    // A logging failure must not cause a second fatal exception.
  }
  sentry.withScope((scope) => {
    scope.setTag('component', context.domain)
    scope.setTag('operation', context.operation)
    scope.setTag('error_domain', context.domain)
    scope.setTag('error_operation', context.operation)
    scope.setTag('error_handled', String(context.handled))
    scope.setTag('error_priority', context.priority)
    for (const [key, value] of Object.entries(context.extras ?? {})) {
      scope.setExtra(key, value)
    }
    sentry.captureException(error instanceof Error ? error : new Error(String(error)))
  })
}

let handlingFatalMainProcessError = false

process.on('uncaughtException', (error) => {
  if (handlingFatalMainProcessError) {
    process.exit(1)
  }
  handlingFatalMainProcessError = true
  reportMainProcessError(error, {
    domain: 'application',
    handled: false,
    operation: 'uncaught_exception',
    priority: 'critical',
  })
  void flushSentry(2000).finally(() => process.exit(1))
})

const knowledgeBaseInitPromise =
  IS_HARMONY_BUILD && !IS_HARMONY_KB_ENABLED
    ? Promise.resolve()
    : import('./knowledge-base/index.js')
        .then((mod) => mod.getInitPromise())
        .catch((error) => {
          log.error('[KB] Failed to initialize knowledge base during bootstrap:', error)
        })

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])

function initializeSessionAttachmentRagAfterAppReady() {
  if (IS_HARMONY_BUILD) {
    return Promise.resolve()
  }
  return import('./session-attachment-rag/index.js')
    .then((mod) => mod.getInitPromise())
    .catch((error) => {
      log.error('[SessionAttachmentRAG] Failed to initialize during bootstrap:', error)
    })
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  return TRUTHY_ENV_VALUES.has(value.trim().toLowerCase())
}

function detectContainerEnvironment(): boolean {
  if (process.env.CONTAINER === 'docker' || !!process.env.KUBERNETES_SERVICE_HOST) {
    return true
  }
  if (fs.existsSync('/.dockerenv')) {
    return true
  }
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8')
    return /docker|containerd|kubepods|podman|lxc/i.test(cgroup)
  } catch {
    return false
  }
}

type LinuxRuntimeFlags = {
  disableGpu: boolean
  disableDevShmUsage: boolean
}

function getLinuxRuntimeFlags(): LinuxRuntimeFlags {
  const forceGpu = isTruthyEnv(process.env.CHATBOX_FORCE_GPU)
  const forceDisableGpu = isTruthyEnv(process.env.CHATBOX_DISABLE_GPU)
  const isCI = isTruthyEnv(process.env.CI)
  const isContainer = detectContainerEnvironment()
  const hasDisplayServer = !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY

  return {
    disableGpu: forceGpu ? false : forceDisableGpu || isCI || isContainer || !hasDisplayServer,
    disableDevShmUsage: isCI || isContainer,
  }
}

// Linux startup compatibility flags:
// - Disable GPU only in constrained environments (CI/container/headless) or when explicitly requested.
// - Keep GPU enabled on normal Linux desktops for better rendering performance.
// - Use /tmp instead of /dev/shm only in CI/container environments.
if (process.env.VITE_RUN_HISTORY === '1') {
  app.commandLine.appendSwitch('dns-prefetch-disable')
  app.commandLine.appendSwitch('disable-preconnect')
}

// Must run before app.whenReady().
if (process.platform === 'linux' && !IS_HARMONY_BUILD) {
  const linuxRuntimeFlags = getLinuxRuntimeFlags()
  if (linuxRuntimeFlags.disableGpu) {
    app.disableHardwareAcceleration()
    app.commandLine.appendSwitch('disable-gpu')
  }
  if (linuxRuntimeFlags.disableDevShmUsage) {
    app.commandLine.appendSwitch('disable-dev-shm-usage')
  }
  const { disableGpu, disableDevShmUsage } = linuxRuntimeFlags
  log.info(`[Linux startup flags] disableGpu=${disableGpu}, disableDevShmUsage=${disableDevShmUsage}`)
}

// This line fixes incorrect Windows notification title and icon; the title would wrongly show as electron.app.Chatbox
// Reference: https://stackoverflow.com/questions/65859634/notification-from-electron-shows-electron-app-electron
if (process.platform === 'win32') {
  app.setAppUserModelId(app.name)
}

const RESOURCES_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'assets')
  : path.join(__dirname, '../../assets')

const getAssetPath = (...paths: string[]): string => {
  return path.join(RESOURCES_PATH, ...paths)
}

// Dev environment uses the chatbox-dev:// protocol to avoid clashing with the release build
const PROTOCOL_SCHEME = process.defaultApp ? 'chatbox-dev' : 'chatbox'

if (MAIN_RUNTIME_POLICY.registerProtocolClient) {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [path.resolve(process.argv[1])])
    }
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME)
  }
  log.info(`📱 URL Scheme registered: ${PROTOCOL_SCHEME}://`)
} else {
  log.info('URL Scheme registration skipped in QA mode')
}

// --------- Global variables ---------

let mainWindow: BrowserWindow | null = null
// macOS delivers the URL that launched the app through open-url before the startup window exists;
// it is held here and opened once startup has created the window.
let startupWindowCreated = false
let startupDeepLink: string | undefined
let taskCloseProtected = false
let taskQuitRequested = false
let tray: Tray | null = null
// Set when the app is genuinely quitting (tray Quit, window-all-closed, updater, menu).
// The window close handler consults it so background mode cannot veto a real quit.
let isQuitting = false
// Run counts pushed by the renderer from the run ledger. The quit guard and the tray tooltip read them.
let runSummary: RunSummary = { running: 0, waiting: 0 }
// The quit guard dialog is showing in the renderer.
let runQuitPending = false
// The user chose "Stop and quit", so the next quit goes through.
let runQuitConfirmed = false
const liveRunNotifications = new Set<Notification>()

/** Background mode keeps the app alive when the window closes; opt-in only. */
function isBackgroundModeEnabled(): boolean {
  try {
    return getSettings().backgroundMode === true
  } catch {
    return false
  }
}

// --------- Shortcuts ---------

/**
 * Convert renderer-layer shortcuts to the format Electron supports
 * react-hotkeys-hook shortcut format reference: https://react-hotkeys-hook.vercel.app/docs/documentation/useHotkeys/basic-usage#modifiers--special-keys
 * Electron accelerator format reference: https://www.electronjs.org/docs/latest/api/accelerator
 */
function normalizeShortcut(shortcut: string) {
  if (!shortcut) {
    return ''
  }
  let keys = shortcut.split('+')
  keys = keys.map((key) => {
    switch (key) {
      case 'mod':
        return 'CommandOrControl'
      case 'option':
        return 'Alt'
      case 'backquote':
        return '`'
      default:
        return key
    }
  })
  return keys.join('+')
}

/**
 * Check whether a shortcut is valid
 * @param shortcut the shortcut string
 * @returns whether it is a valid shortcut
 */
function isValidShortcut(shortcut: string): boolean {
  if (!shortcut) {
    return false
  }
  const keys = shortcut.split('+')
  // Check that it contains at least one non-modifier key
  const hasNonModifier = keys.some((key) => {
    const normalizedKey = key.trim().toLowerCase()
    return ![
      'mod',
      'command',
      'cmd',
      'control',
      'ctrl',
      'commandorcontrol',
      'option',
      'alt',
      'shift',
      'super',
    ].includes(normalizedKey)
  })
  return hasNonModifier
}

function registerShortcuts(shortcutSetting?: ShortcutSetting) {
  if (!MAIN_RUNTIME_POLICY.registerGlobalShortcuts) {
    return
  }
  if (!shortcutSetting) {
    shortcutSetting = getSettings().shortcuts
  }
  if (!shortcutSetting) {
    return
  }
  try {
    const quickToggle = normalizeShortcut(shortcutSetting.quickToggle)
    if (isValidShortcut(quickToggle)) {
      globalShortcut.register(quickToggle, () => showOrHideWindow())
    }
  } catch (error) {
    log.error('Failed to register shortcut [windowQuickToggle]:', error)
  }
}

function unregisterShortcuts() {
  if (!MAIN_RUNTIME_POLICY.registerGlobalShortcuts) {
    return
  }
  return globalShortcut.unregisterAll()
}

// --------- Tray icon ---------

/** Bring the main window back from the tray (creates it when missing). */
async function restoreFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await createWindow()
    return
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
  // Same hint the global-shortcut restore path sends: focus the message input.
  mainWindow.webContents.send('window-show')
}

function createTray() {
  const locale = new Locale()
  let iconPath = getAssetPath('icon.png')
  if (process.platform === 'darwin') {
    // Command to generate iconTemplate.png
    // gm convert -background none ./iconTemplateRawPreview.png -resize 130% -gravity center -extent 512x512 iconTemplateRaw.png
    // gm convert ./iconTemplateRaw.png -colorspace gray -negate -threshold 50% -resize 16x16 -units PixelsPerInch -density 72 iconTemplate.png
    // gm convert ./iconTemplateRaw.png -colorspace gray -negate -threshold 50% -resize 64x64 -units PixelsPerInch -density 144 iconTemplate@2x.png
    iconPath = getAssetPath('iconTemplate.png')
  } else if (process.platform === 'win32') {
    iconPath = getAssetPath('icon.ico')
  }
  tray = new Tray(iconPath)
  const contextMenu = Menu.buildFromTemplate([
    {
      label: locale.t('Restore'),
      click: () => void restoreFromTray(),
    },
    {
      label: locale.t('Quit'),
      click: () => app.quit(),
    },
  ])
  tray.setToolTip(formatRunTooltip(runSummary))
  tray.setContextMenu(contextMenu)
  tray.on('double-click', () => void restoreFromTray())
  return tray
}

// --------- Run recovery: quit guard, tray counts, notifications ---------

/** Quitting now would cut off running work and the user has not decided yet. */
function runQuitNeedsConfirmation() {
  return !runQuitConfirmed && runSummary.running > 0 && !!mainWindow && !mainWindow.isDestroyed()
}

/** Shows the quit guard in the renderer, bringing the window back from the tray if needed. */
async function requestRunQuitConfirmation() {
  if (runQuitPending) {
    mainWindow?.show()
    mainWindow?.focus()
    return
  }
  runQuitPending = true
  await restoreFromTray()
  mainWindow?.webContents.send('runs:quit-requested')
}

/** "Keep running in tray": the app stays alive with the window hidden. */
function keepRunsInTray() {
  if (!tray && MAIN_RUNTIME_POLICY.createTray) {
    try {
      createTray()
    } catch (e) {
      log.error('tray: failed to create for running runs', e)
    }
  }
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (tray) {
    windowState.saveState(mainWindow)
    mainWindow.hide()
  } else {
    // No tray to come back from, so do not hide the window out of reach.
    mainWindow.minimize()
  }
}

function showRunStopNotification(notice: RunStopNotice) {
  if (!Notification.isSupported()) return
  const notification = new Notification({ title: 'Lumina Chat', body: runStopNotificationBody(notice.kind) })
  liveRunNotifications.add(notification)
  const release = () => liveRunNotifications.delete(notification)
  notification.on('close', release)
  notification.on('failed', release)
  notification.on('click', () => {
    release()
    void restoreFromTray().then(() => {
      const contents = mainWindow?.webContents
      if (!contents) return
      const open = () => contents.send('runs:open', { runId: notice.runId, sessionId: notice.sessionId })
      if (contents.isLoading()) contents.once('did-finish-load', open)
      else open()
    })
  })
  notification.show()
}

function ensureTray() {
  if (!MAIN_RUNTIME_POLICY.createTray) {
    return
  }
  // The tray only exists in background mode: it is the sole way back into a
  // window that closing has hidden instead of quitting the app.
  if (!isBackgroundModeEnabled()) {
    return
  }
  if (tray) {
    log.info('tray: already exists')
    return tray
  }
  try {
    createTray()
    log.info('tray: created')
  } catch (e) {
    log.error('tray: failed to create', e)
  }
}

/** Reconcile tray presence with the persisted backgroundMode setting. */
function syncTrayForSettings() {
  if (isBackgroundModeEnabled()) {
    ensureTray()
  } else {
    destroyTray()
  }
}

function destroyTray() {
  if (!tray) {
    log.info('tray: skip destroy because it does not exist')
    return
  }
  try {
    tray.destroy()
    tray = null
    log.info('tray: destroyed')
  } catch (e) {
    log.error('tray: failed to destroy', e)
  }
}

// --------- Dev mode ---------

if (process.env.NODE_ENV === 'production') {
  sourceMapSupport.install()
}

const isDebug = process.env.NODE_ENV === 'development' || process.env.DEBUG_PROD === 'true'

if (isDebug) {
  electronDebug()
}

// const installExtensions = async () => {
//     const installer = require('electron-devtools-installer')
//     const forceDownload = !!process.env.UPGRADE_EXTENSIONS
//     const extensions = ['REACT_DEVELOPER_TOOLS']

//     return installer
//         .default(
//             extensions.map((name) => installer[name]),
//             forceDownload
//         )
//         .catch(console.log)
// }

// --------- Window management ---------

async function createWindow() {
  if (isDebug) {
    // No longer install the DEBUG browser extension; it may be incompatible, so debug directly in the page instead
    // await installExtensions()
  }

  const [state] = windowState.getState()
  if (MAIN_RUNTIME_POLICY.isQa) {
    const bounds = resolveQaWindowBounds({
      displays: screen.getAllDisplays().map((display) => ({ id: display.id, workArea: display.workArea })),
      cursor: screen.getCursorScreenPoint(),
      mode: getQaWindowPlacementMode({ CHATBOX_QA_WINDOW: process.env.CHATBOX_QA_WINDOW }),
    })
    state.x = bounds.x
    state.y = bounds.y
    state.width = bounds.width
    state.height = bounds.height
  }

  const qaWindowTitle = MAIN_RUNTIME_POLICY.qaTaskId ? `[QA:${MAIN_RUNTIME_POLICY.qaTaskId}] Lumina Chat` : undefined

  const nativeSessionStorage = await usesNativeSessionStorage()
  mainWindow = new BrowserWindow({
    show: false,
    ...(qaWindowTitle ? { title: qaWindowTitle } : {}),
    // remove the default titlebar
    titleBarStyle: 'hidden',
    // expose window controlls in Windows/Linux
    frame: false,
    trafficLightPosition: { x: 10, y: 13 },
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: windowState.minWidth,
    minHeight: windowState.minHeight,
    icon: getAssetPath('icon.png'),
    webPreferences: {
      additionalArguments: [
        ...(mainInferenceSchedulingEnabled ? [MAIN_SCHEDULER_ARGUMENT] : []),
        ...(nativeSessionStorage ? [NATIVE_SESSION_ARGUMENT] : []),
      ],
      spellcheck: true,
      webSecurity: false, // One of its effects is solving CORS issues
      allowRunningInsecureContent: false,
      preload:
        app.isPackaged || IS_HARMONY_BUILD
          ? path.join(__dirname, '../preload/index.js')
          : path.join(__dirname, '../../out/preload/index.js'),
    },
  })

  if (qaWindowTitle) {
    // Only block page overwrites — do not setTitle here. setTitle / document.title
    // re-emit page-title-updated and can re-enter under SPA navigations.
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault()
    })
    mainWindow.setTitle(qaWindowTitle)
  }

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    taskCloseProtected = false
    taskQuitRequested = false
    runQuitPending = false
    runSummary = { running: 0, waiting: 0 }
    // The OS or the user ended the process; nothing in the renderer failed.
    if (details.reason === 'killed' || details.reason === 'clean-exit') {
      log.warn(`Renderer process exited: ${details.reason} (exit code ${details.exitCode})`)
      return
    }
    reportMainProcessError(new Error(`Renderer process exited unexpectedly: ${details.reason}`), {
      domain: 'renderer-process',
      extras: {
        exitCode: details.exitCode,
        reason: details.reason,
      },
      handled: false,
      operation: 'render_process_gone',
      priority: 'critical',
    })
  })

  if (IS_HARMONY_BUILD) {
    mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      if (level >= 2) {
        log.error(`[Harmony renderer] ${message} (${sourceId}:${line})`)
      }
    })
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
      log.error(`[Harmony renderer] did-fail-load ${errorCode}: ${errorDescription}`)
    })
    const harmonyWindow = mainWindow as BrowserWindow & { setUseNativeFrame?: (visible: boolean) => void }
    if (typeof harmonyWindow.setUseNativeFrame === 'function') {
      harmonyWindow.setUseNativeFrame(false)
    }
    if (typeof mainWindow.setWindowButtonVisibility === 'function') {
      mainWindow.setWindowButtonVisibility(false)
    }
  }

  let hasShownMainWindow = false
  const showMainWindow = () => {
    if (hasShownMainWindow) {
      return
    }
    if (!mainWindow) {
      throw new Error('"mainWindow" is not defined')
    }
    hasShownMainWindow = true
    if (process.env.START_MINIMIZED) {
      mainWindow.minimize()
    } else if (MAIN_RUNTIME_POLICY.isQa) {
      // Map the window for Playwright without activating the app.
      mainWindow.showInactive()
    } else {
      if (state.mode === windowState.WindowMode.Maximized) {
        mainWindow.maximize()
      }
      if (state.mode === windowState.WindowMode.Fullscreen) {
        mainWindow.setFullScreen(true)
      }
      mainWindow.show()
    }
  }

  mainWindow.once('ready-to-show', showMainWindow)

  // Load the local URL for development or the local
  // html file for production
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(applyDevLaunchHashToUrl(process.env['ELECTRON_RENDERER_URL'], DEV_LAUNCH_HASH))
    // Vite can spend a while re-optimizing dependencies during development,
    // especially under x64 emulation on Windows ARM64. Show the window while
    // navigation is in progress instead of leaving it accessible only through
    // the tray until the renderer has finished its first paint.
    showMainWindow()
  } else if (DEV_LAUNCH_HASH) {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: DEV_LAUNCH_HASH })
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // Save window size and position when the window closes
  mainWindow.on('close', (event) => {
    if (taskCloseProtected) {
      event.preventDefault()
      mainWindow?.webContents.send('task-operation:close-requested')
      return
    }
    // Background mode: closing hides the window and keeps the app in the tray.
    // A real quit (isQuitting) always proceeds so tray Quit cannot be vetoed.
    if (!isQuitting && isBackgroundModeEnabled()) {
      event.preventDefault()
      if (mainWindow) {
        windowState.saveState(mainWindow)
        mainWindow.hide()
      }
      return
    }
    // Closing the window outside background mode quits the app, which would cut off running work.
    if (!isQuitting && runQuitNeedsConfirmation()) {
      event.preventDefault()
      void requestRunQuitConfirmation()
      return
    }
    if (mainWindow) {
      windowState.saveState(mainWindow)
    }
  })

  mainWindow.on('closed', () => {
    taskCloseProtected = false
    taskQuitRequested = false
    runQuitPending = false
    runSummary = { running: 0, waiting: 0 }
    mainWindow = null
  })

  // Send maximized state changes to renderer
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true)
  })

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false)
  })

  mainWindow.on('focus', () => {
    mainWindow?.webContents.send('window:focused')
  })

  const menuBuilder = new MenuBuilder(mainWindow)
  menuBuilder.buildMenu()

  // Open urls in the user's browser
  mainWindow.webContents.setWindowOpenHandler((edata) => {
    if (!isBlockedVendorUrl(edata.url)) shell.openExternal(edata.url)
    return { action: 'deny' }
  })

  // Hide the menu bar at the top of the app on Windows and Linux
  // https://www.computerhope.com/jargon/m/menubar.htm
  mainWindow.setMenuBarVisibility(false)

  // Network issues
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        // 'Content-Security-Policy': ['default-src \'self\'']
        // 'Content-Security-Policy': ['*'], // to support proxies
      },
    })
  })

  // Listen for system theme updates
  nativeTheme.on('updated', () => {
    mainWindow?.webContents.send('system-theme-updated')
  })

  return mainWindow
}

async function showOrHideWindow() {
  if (!mainWindow) {
    await createWindow()
    return
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
    mainWindow.focus()
    mainWindow.webContents.send('window-show')
  } else if (mainWindow?.isFocused()) {
    // Fix the black-screen issue when hiding on macOS fullscreen
    if (mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false)
    }
    mainWindow.hide()
    // mainWindow.minimize()
  } else {
    // Fix the focus issue on macOS
    mainWindow.hide()
    mainWindow.show()
    mainWindow.focus()
    // Fix the focus issue on macOS fullscreen
    mainWindow.webContents.send('window-show')
  }
}

// --------- App management ---------

const quitForInstallRequested = process.platform === 'win32' && isQuitForInstallRequested(process.argv)
const gotTheLock = MAIN_RUNTIME_POLICY.requestSingleInstanceLock ? app.requestSingleInstanceLock() : true

if (quitForInstallRequested) {
  log.info('installer: quit helper instance exiting')
  app.quit()
} else if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', async (_event, commandLine, _workingDirectory) => {
    if (process.platform === 'win32' && isQuitForInstallRequested(commandLine)) {
      log.info('installer: running instance received quit request')
      app.quit()
      return
    }

    // on windows and linux, the deep link is passed in the command line
    const url = commandLine.find((arg) => arg.startsWith('chatbox://') || arg.startsWith('chatbox-dev://'))

    if (url) {
      // Deep Link case: always show and focus the window
      if (!mainWindow) {
        // Window not created yet; create it immediately
        await createWindow()
      }

      if (mainWindow) {
        if (mainWindow.isMinimized()) {
          mainWindow.restore()
        }
        mainWindow.show()
        mainWindow.focus()

        // Ensure the window finished loading before handling the Deep Link
        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', () => {
            if (mainWindow) {
              handleDeepLink(mainWindow, url)
            }
          })
        } else {
          handleDeepLink(mainWindow, url)
        }
      }
    } else {
      // Non-Deep-Link case: toggle show/hide
      await showOrHideWindow()
    }
  })

  app.on('window-all-closed', () => {
    if (hasActiveBasicChatRuns()) return
    if (IS_HARMONY_BUILD) {
      exitHarmonyApp()
      return
    }
    // Closing the last window ends the app. Background mode never reaches
    // here: its close handler hides the window instead of closing it.
    if (isQuitting) return
    // Slice 7j: with the main-host gateway on, durable pending work (an
    // unexpired pending approval, an active Judge review, a non-empty queue)
    // keeps the app — and the local HTTP server — alive with no window.
    if (!hasMainBasicChatGateway()) {
      app.quit()
      return
    }
    void mainBasicChatHasPendingWork().then((pending) => {
      if (pending || isQuitting || mainWindow) return
      app.quit()
    })
  })

  app
    .whenReady()
    .then(async () => {
      desktopSettings.read()
      startConfigBackups()
      installSessionPrivacy(session.defaultSession)
      app.on('session-created', installSessionPrivacy)
      await knowledgeBaseInitPromise
      const startLocalApi = registerLocalChatApi(() => mainWindow)
      await createWindow()
      void startLocalApi?.().catch((error) => console.error('[Wao API] Could not start:', error.message))
      // Phase 2: scheduled tasks start once the window exists; sends wait for the chat controller.
      startScheduledTasks(() => mainWindow)
      startupWindowCreated = true
      await initializeSessionAttachmentRagAfterAppReady()
      ensureTray()
      // HarmonyOS HAP updates are distributed outside electron-updater.
      if (MAIN_RUNTIME_POLICY.startAppUpdater) {
        new AppUpdater(() => mainWindow)
      }

      // Handle startup Deep Links: macOS delivers them via open-url before window creation; Windows/Linux via command-line arguments
      const url =
        process.platform === 'darwin'
          ? startupDeepLink
          : process.argv.find((arg) => arg.startsWith('chatbox://') || arg.startsWith('chatbox-dev://'))
      startupDeepLink = undefined
      if (url && mainWindow) {
        // Ensure the window finished loading before handling the Deep Link
        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', () => {
            if (mainWindow) {
              handleDeepLink(mainWindow, url)
            }
          })
        } else {
          handleDeepLink(mainWindow, url)
        }
      }
      app.on('activate', () => {
        // On macOS it's common to re-create a window in the app when the
        // dock icon is clicked and there are no other windows open.
        if (mainWindow === null) {
          createWindow()
        }
        if (mainWindow && !mainWindow.isVisible()) {
          mainWindow.show()
          mainWindow.focus()
        }
      })
      // Window size/position change listening largely follows VSCode's implementation /Users/benn/Documents/w/vscode/src/vs/platform/windows/electron-main/windowsStateHandler.ts
      // When a window looses focus, save all windows state. This allows to
      // prevent loss of window-state data when OS is restarted without properly
      // shutting down the application (https://github.com/microsoft/vscode/issues/87171)
      app.on('browser-window-blur', () => {
        if (mainWindow) {
          windowState.saveState(mainWindow)
        }
      })
      registerShortcuts()
      proxy.init()
      app.on('will-quit', () => {
        try {
          unregisterShortcuts()
        } catch (e) {
          log.error('shortcut: failed to unregister', e)
        }
        mcpIpc.closeAllTransports()
        destroyTray()
      })
      app.on('before-quit', (event) => {
        if (taskCloseProtected) {
          event.preventDefault()
          taskQuitRequested = true
          mainWindow?.webContents.send('task-operation:close-requested')
          return
        }
        // Every quit path ends here (tray Quit, menu, Cmd+Q, last window closed), so one check
        // covers them all. With no running runs this does nothing and Quit exits straight away.
        if (runQuitNeedsConfirmation()) {
          event.preventDefault()
          void requestRunQuitConfirmation()
          return
        }
        isQuitting = true
        // Best-effort graceful stop for renderer-owned work (active Judge
        // sessions). Renderer-owned processes are torn down with the window;
        // main-owned children are killed by the before-quit cleanup hooks.
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:shutdown')
        }
        destroyTray()
      })
    })
    .catch((err: unknown) => {
      log.error('App initialization failed:', err)
      reportMainProcessError(err, {
        domain: 'application',
        handled: false,
        operation: 'app_initialization',
        priority: 'critical',
      })
    })
}

// macos uses this event to handle deep links
app.on('open-url', async (_event, url) => {
  if (!startupWindowCreated) {
    startupDeepLink = url
    return
  }
  if (!mainWindow) {
    // Window not created yet; create it immediately
    await createWindow()
  }

  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()

    // Ensure the window finished loading before handling the Deep Link
    if (mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once('did-finish-load', () => {
        if (mainWindow) {
          handleDeepLink(mainWindow, url)
        }
      })
    } else {
      handleDeepLink(mainWindow, url)
    }
  }
})

// --------- IPC listeners ---------

registerFileTransferIpc()

registerGenericStoreHandlers(store)

ipcMain.handle('getStoreBlob', async (event, key) => {
  return getStoreBlob(key)
})
ipcMain.handle('setStoreBlob', async (event, key, value: string) => {
  return setStoreBlob(key, value)
})
ipcMain.handle('delStoreBlob', async (event, key) => {
  return delStoreBlob(key)
})
ipcMain.handle('listStoreBlobKeys', async (event) => {
  return listStoreBlobKeys()
})

ipcMain.handle('getVersion', () => {
  return app.getVersion()
})
ipcMain.handle('getPlatform', () => {
  return IS_HARMONY_BUILD ? 'harmony' : process.platform
})
ipcMain.handle('getArch', () => {
  return process.arch
})
ipcMain.handle('getHostname', () => {
  return os.hostname()
})
ipcMain.handle('getDeviceName', () => {
  if (process.platform === 'darwin') {
    try {
      const { execSync } = require('child_process')
      const computerName = execSync('scutil --get ComputerName', { encoding: 'utf8' }).trim()
      return computerName || os.hostname()
    } catch (error) {
      return os.hostname()
    }
  } else if (process.platform === 'win32') {
    return process.env.COMPUTERNAME || os.hostname()
  } else {
    return os.hostname()
  }
})
ipcMain.handle('getLocale', () => {
  try {
    return app.getLocale()
  } catch (e: unknown) {
    return ''
  }
})
ipcMain.handle('openLink', (event, link) => {
  assertAllowedNetworkUrl(link)
  return shell.openExternal(link)
})
ipcMain.handle('window:is-focused', () => {
  return Boolean(mainWindow?.isFocused())
})
ipcMain.handle('ensureShortcutConfig', (event, json) => {
  const config: ShortcutSetting = JSON.parse(json)
  unregisterShortcuts()
  registerShortcuts(config)
})

ipcMain.handle('shouldUseDarkColors', () => nativeTheme.shouldUseDarkColors)

ipcMain.handle('ensureProxy', (event, json) => {
  const config: { proxy?: string } = JSON.parse(json)
  return proxy.ensure(config.proxy)
})

ipcMain.handle('relaunch', () => {
  app.relaunch()
  app.quit()
})

ipcMain.handle('analysticTrackingEvent', (event, dataJson) => {
  const data = JSON.parse(dataJson)
  analystic.event(data.name, data.params).catch((e) => {
    log.error('analystic_tracking_event', e)
  })
})

ipcMain.handle('getConfig', (event) => {
  return getConfig()
})

const mcpSecretStore = new McpSecretStore(app.getPath('userData'), desktopCredentialEncryption)
const mcpRuntime = mainInferenceSchedulingEnabled
  ? createMainMcpRuntime({
      userDataDir: app.getPath('userData'),
      encryption: desktopCredentialEncryption,
      secretStore: mcpSecretStore,
      readSettings: () => desktopSettings.readForOperation().settings,
      onStatus: (event) => {
        const owner = mainWindow?.webContents
        if (owner && !owner.isDestroyed()) owner.send(MCP_SERVICE_STATUS, event)
      },
    })
  : undefined
if (mcpRuntime) {
  const syncMcp = () => {
    void mcpRuntime.sync().catch((error: unknown) => log.warn('MCP server sync failed', error))
  }
  desktopSettings.subscribe(syncMcp)
  syncMcp()
}

registerMcpSecretHandlers(() => mainWindow?.webContents, mcpSecretStore, () => {
  if (!mcpRuntime) return
  void mcpRuntime.sync().catch((error: unknown) => log.warn('MCP server sync failed', error))
})

registerDesktopSettingsHandlers(() => mainWindow?.webContents, desktopSettings, () => {
  try {
    syncTrayForSettings()
  } catch {
    console.error('Could not synchronize the tray after a settings commit.')
  }
})

// Slice 7l: one-time handoff of the renderer-persisted memory values into this process's store.
registerMemoryStoreMigrationHandler(() => mainWindow?.webContents)

ipcMain.handle('shouldShowAboutDialogWhenStartUp', (event) => {
  const currentVersion = app.getVersion()
  if (store.get('lastShownAboutDialogVersion', '') === currentVersion) {
    return false
  }
  store.set('lastShownAboutDialogVersion', currentVersion)
  return true
})

ipcMain.handle('appLog', (event, dataJson) => {
  const data: { level: string; message: string } = JSON.parse(dataJson)
  data.message = 'APP_LOG: ' + data.message
  switch (data.level) {
    case 'info':
      log.info(data.message)
      break
    case 'error':
      log.error(data.message)
      break
    default:
      log.info(data.message)
  }
})

ipcMain.handle('exportLogs', async () => {
  try {
    const fsPromises = await import('fs/promises')
    const logPath = log.transports.file.getFile()?.path
    if (!logPath) {
      return ''
    }
    const content = await fsPromises.readFile(logPath, 'utf-8')
    return content
  } catch (error) {
    log.error('Failed to export logs:', error)
    return ''
  }
})

ipcMain.handle('clearLogs', async () => {
  try {
    const fsPromises = await import('fs/promises')
    const logPath = log.transports.file.getFile()?.path
    if (logPath) {
      await fsPromises.writeFile(logPath, '', 'utf-8')
    }
  } catch (error) {
    log.error('Failed to clear logs:', error)
  }
})

ipcMain.handle('ensureAutoLaunch', (event, enable: boolean) => {
  if (isDebug) {
    log.info('ensureAutoLaunch: skip by debug mode')
    return
  }
  return autoLauncher.ensure(enable)
})

ipcMain.handle('parseFileLocally', async (event, dataJSON: string) => {
  const params: { filePath: string } = JSON.parse(dataJSON)
  try {
    const data = await parseFile(params.filePath)
    return JSON.stringify({ text: data, isSupported: true })
  } catch (e) {
    log.error(`parseFileLocally failed: "${params.filePath}"`, e)
    // Forward a known parser error code (e.g. password-protected / too large) so
    // the renderer can show an accurate message; keep other errors generic.
    const errorCode = e instanceof Error && KNOWN_LOCAL_PARSER_ERROR_CODES.has(e.message) ? e.message : undefined
    return JSON.stringify({ isSupported: false, errorCode })
  }
})

const FS_READ_DEFAULT_LINES = 500
const FS_READ_MAX_LINES = 2000
const FS_MAX_LINE_LENGTH = 2000
const FS_LIST_MAX_ENTRIES = 200

function truncateFsLine(line: string) {
  return line.length > FS_MAX_LINE_LENGTH ? `${line.slice(0, FS_MAX_LINE_LENGTH - 3)}...` : line
}

ipcMain.handle(
  'fs:read',
  async (_event, params: { filePath: string; offset?: number; limit?: number; boundaryRoots?: string[] }) => {
  try {
    let resolved = path.resolve(params.filePath)
    if (params.boundaryRoots !== undefined) {
      // Judge reviews pass boundaryRoots (possibly empty: empty denies everything).
      const boundary = checkFsReadBoundary(resolved, params.boundaryRoots)
      if (!boundary.ok) return { success: false, error: boundary.error }
      resolved = boundary.canonicalDir
    }
    assertDesktopToolPathAllowed(resolved, () => app.getPath('userData'))
    const stat = await fs.promises.stat(resolved)
    if (!stat.isFile()) {
      return { success: false, error: 'Path is not a file' }
    }

    const text = await fs.promises.readFile(resolved, 'utf8')
    const lines = text.split('\n')
    const startLine = Math.max(1, Math.floor(params.offset ?? 1))
    const limit = Math.min(FS_READ_MAX_LINES, Math.max(1, Math.floor(params.limit ?? FS_READ_DEFAULT_LINES)))
    const selected = lines.slice(startLine - 1, startLine - 1 + limit)
    const content = selected.map(truncateFsLine).join('\n')
    const truncatedLineCount = selected.filter((line) => line.length > FS_MAX_LINE_LENGTH).length
    const endLine = selected.length > 0 ? startLine + selected.length - 1 : startLine

    return {
      success: true,
      content,
      startLine,
      endLine,
      totalLines: lines.length,
      ...(truncatedLineCount > 0 ? { truncatedLineCount } : {}),
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
  }
)

// Same read-only trust level as fs:read; the renderer downscales before anything is
// stored or sent, so the cap only guards against reading a huge file into memory.
ipcMain.handle('fs:read-image', async (_event, params: { filePath: string }) => {
  try {
    const resolved = path.resolve(params.filePath)
    assertDesktopToolPathAllowed(resolved, () => app.getPath('userData'))
    const result = await readRegularFileBytesBounded(resolved, VIEW_IMAGE_MAX_READ_BYTES)
    if (!result.success && result.reason === 'not-regular-file') {
      return { success: false, error: 'Path is not a file' }
    }
    if (!result.success) {
      return { success: false, error: formatTooLargeFileRead(result, 'Image file') }
    }
    return { success: true, bytes: bufferToArrayBuffer(result.bytes) }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('workspace:read-instructions', async (_event, directories: string[]) => {
  return loadWorkspaceInstructions(directories)
})

ipcMain.handle('fs:list', async (_event, params: { dirPath: string }) => {
  try {
    const resolved = path.resolve(params.dirPath)
    assertDesktopToolPathAllowed(resolved, () => app.getPath('userData'), true)
    const entries = await fs.promises.readdir(resolved, { withFileTypes: true })
    const rows = await Promise.all(
      entries.slice(0, FS_LIST_MAX_ENTRIES).map(async (entry) => {
        const entryPath = path.join(resolved, entry.name)
        const stat = await fs.promises.stat(entryPath).catch(() => null)
        const type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other'
        const size = stat?.size ?? 0
        return `${type}\t${size}\t${entry.name}`
      })
    )
    const suffix =
      entries.length > FS_LIST_MAX_ENTRIES ? `\n... ${entries.length - FS_LIST_MAX_ENTRIES} more entries` : ''
    return { success: true, content: rows.join('\n') + suffix }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle(
  'fs:search',
  async (
    _event,
    params: { pattern: string; dirPath: string; regex?: boolean; include?: string; boundaryRoots?: string[] }
  ) => {
    // Judge reviews pass boundaryRoots (possibly empty: empty denies everything).
    // Authoritative enforcement: realpath + junction walk before ripgrep runs.
    if (params.boundaryRoots !== undefined) {
      const boundary = checkFsSearchBoundary(params.dirPath, params.boundaryRoots)
      if (!boundary.ok) return { success: false, error: boundary.error }
    }
    try {
      assertDesktopToolPathAllowed(params.dirPath, () => app.getPath('userData'), true)
    } catch (error) {
      return { success: false, error: String(error) }
    }
    return runRipgrepSearch({
      root: params.dirPath,
      pattern: params.pattern,
      regex: params.regex,
      include: params.include,
    })
  }
)

ipcMain.handle('fs:write', async (_event, params: { filePath: string; content: string }) => {
  try {
    const resolved = path.resolve(params.filePath)
    assertDesktopToolPathAllowed(resolved, () => app.getPath('userData'))
    await writeTextFile(resolved, params.content)
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('fs:edit', async (_event, params: FileEditRequest) => {
  assertDesktopToolPathAllowed(params.filePath, () => app.getPath('userData'))
  return editTextFile(params)
})

ipcMain.handle('parseUrl', async (event, url: string) => {
  // const result = await readability(url, { maxLength: 1000 })
  // const key = 'parseUrl-' + uuidv4()
  // await setStoreBlob(key, result.text)
  // return JSON.stringify({ key, title: result.title })
  return JSON.stringify({ key: '', title: '' })
})

ipcMain.handle('isFullscreen', () => {
  return mainWindow?.isFullScreen() || false
})

ipcMain.handle('setFullscreen', (event, enable: boolean) => {
  if (!mainWindow) {
    return
  }
  if (enable) {
    mainWindow.setFullScreen(true)
  } else {
    // Fix the black-screen issue when hiding on macOS fullscreen
    if (mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false)
    }
    mainWindow.hide()
  }
})

ipcMain.handle('switch-theme', (event, theme: 'dark' | 'light') => {
  if (!mainWindow || process.platform !== 'darwin' || typeof mainWindow.setTitleBarOverlay !== 'function') {
    return
  }
  mainWindow.setTitleBarOverlay({
    color: theme === 'dark' ? '#282828' : 'white',
    symbolColor: theme === 'dark' ? 'white' : 'black',
  })
})

ipcMain.handle('dialog:openDirectory', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Working Directory',
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true }
  }
  return { canceled: false, path: result.filePaths[0] }
})

ipcMain.handle('window:minimize', () => {
  mainWindow?.minimize()
})

ipcMain.handle('window:maximize', () => {
  mainWindow?.maximize()
})

ipcMain.handle('window:unmaximize', () => {
  mainWindow?.unmaximize()
})

function closeMainWindow() {
  if (IS_HARMONY_BUILD) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      windowState.saveState(mainWindow)
    }
    setImmediate(() => {
      exitHarmonyApp()
    })
    return
  }
  mainWindow?.close()
}

ipcMain.handle('window:close', () => {
  if (taskCloseProtected) {
    mainWindow?.webContents.send('task-operation:close-requested')
    return
  }
  closeMainWindow()
})

ipcMain.handle('task-operation:set-active', (event, active: unknown) => {
  if (event.sender !== mainWindow?.webContents || typeof active !== 'boolean') return
  taskCloseProtected = active
})

ipcMain.handle('runs:summary', (event, value: unknown) => {
  const summary = parseRunSummary(value)
  if (event.sender !== mainWindow?.webContents || !summary) return
  runSummary = summary
  tray?.setToolTip(formatRunTooltip(runSummary))
})

ipcMain.handle('runs:notify', (event, value: unknown) => {
  const notice = parseRunStopNotice(value)
  if (event.sender !== mainWindow?.webContents || !notice) return
  showRunStopNotification(notice)
})

ipcMain.handle('runs:quit-response', (event, value: unknown) => {
  const choice = parseRunQuitChoice(value)
  if (event.sender !== mainWindow?.webContents || !choice || !runQuitPending) return
  runQuitPending = false
  if (choice === 'stop') {
    runQuitConfirmed = true
    app.quit()
    return
  }
  keepRunsInTray()
})

ipcMain.handle('task-operation:finish-close', (event, confirmed: unknown) => {
  if (event.sender !== mainWindow?.webContents || typeof confirmed !== 'boolean') return
  const quit = taskQuitRequested
  taskQuitRequested = false
  if (!confirmed) return
  taskCloseProtected = false
  if (quit) app.quit()
  else closeMainWindow()
})

ipcMain.handle('window:is-maximized', () => {
  return mainWindow?.isMaximized()
})

registerSandboxHandlers(() => mainWindow)
registerTerminalHandlers()
registerSkillsHandlers()
registerOAuthHandlers(desktopSettings, () => mainWindow?.webContents)
registerAgentPersonaHandlers()
registerSafetyListHandlers(() => mainWindow?.webContents)
registerRunCheckpointHandlers(() => mainWindow?.webContents)
registerInferenceSchedulingHandlers(() => mainWindow?.webContents)
registerNativeSessionStorage(() => mainWindow?.webContents)
registerProviderDiscoveryHandler(() => mainWindow?.webContents, desktopSettings, createDiscoveryDependencies)
registerProviderConnectionHandler(() => mainWindow?.webContents, desktopSettings, createDiscoveryDependencies, getConfig)
// Slice 7j: a newly pending approval notifies when no desktop window is visible
// and focused; clicking it restores the window and opens that session/request.
const approvalNotifier = createApprovalNotifier({
  isSupported: () => Notification.isSupported(),
  isWindowPresentAndFocused: () =>
    Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()),
  show: ({ title, body, onClick }) => {
    const notification = new Notification({ title, body })
    liveRunNotifications.add(notification)
    const release = () => liveRunNotifications.delete(notification)
    notification.on('close', release)
    notification.on('failed', release)
    notification.on('click', () => {
      release()
      onClick()
    })
    notification.show()
  },
  push: (notice) => {
    void getLocalChatPush().send(notice)
  },
  openTarget: ({ sessionId, requestId }) => {
    void restoreFromTray().then(() => {
      const contents = mainWindow?.webContents
      if (!contents) return
      const open = () => contents.send('runs:open', { sessionId, requestId })
      if (contents.isLoading()) contents.once('did-finish-load', open)
      else open()
    })
  },
})
const hasActiveBasicChatRuns = registerBasicChatRunHandlers(
  () => mainWindow?.webContents,
  undefined,
  mcpRuntime,
  undefined,
  approvalNotifier
)
if (!IS_HARMONY_BUILD) {
  registerSubscriptionHandlers(() => mainWindow?.webContents)
  registerDesktopDirectRequestHandlers(undefined, () => mainWindow?.webContents)
  registerLocalSpeechHandlers(getAssetPath('whisper'))
  registerEsrganHandlers()
  registerBuiltInBrowserHandlers()
}
