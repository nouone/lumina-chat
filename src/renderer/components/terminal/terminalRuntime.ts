import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import platform from '@/platform'

/**
 * One xterm instance per terminal id, kept alive independently of the panel and of any layout.
 * Each terminal has its own persistent container node; the view moves that node between the
 * visible slot and a hidden host, so scrollback and keyboard input survive panel closes,
 * conversation switches, collapses and app-level navigation. The element is never unmounted.
 */

export interface RuntimeTerminal {
  id: string
  term: Terminal
  fitAddon: FitAddon
  container: HTMLDivElement
  exited: boolean
  exitCode: number
}

const MAX_SCROLLBACK = 5000
const instances = new Map<string, RuntimeTerminal>()
let subscriptionRef: (() => void) | null = null
let hiddenHost: HTMLDivElement | null = null
let themeObserver: MutationObserver | null = null

function readCssVar(name: string, fallback: string): string {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return value || fallback
  } catch {
    return fallback
  }
}

/** Resolve CSS theme colors to rgba values understood by xterm, including color-mix(). */
function themeColor(name: string, fallback: string): string {
  const value = readCssVar(name, fallback)
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!context) return fallback
  context.fillStyle = fallback
  context.fillStyle = value
  context.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a / 255})`
}

export function terminalTheme() {
  const dark = document.documentElement.getAttribute('data-mantine-color-scheme') === 'dark'
  const foreground = themeColor('--chatbox-tint-primary', dark ? '#ececec' : '#212529')
  const background = themeColor('--chatbox-background-primary', dark ? '#242424' : '#ffffff')
  const muted = themeColor('--chatbox-tint-tertiary', dark ? '#999999' : '#868e96')
  const red = themeColor('--chatbox-tint-error', dark ? '#ff6b6b' : '#c92a2a')
  const green = themeColor('--chatbox-tint-success', dark ? '#63e6be' : '#087f5b')
  const blue = themeColor('--chatbox-tint-brand', dark ? '#74c0fc' : '#1971c2')
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: themeColor('--chatbox-background-brand-secondary-hover', 'rgba(34, 139, 230, 0.25)'),
    black: dark ? '#343a40' : '#212529',
    red: dark ? red : '#c92a2a',
    green: dark ? green : '#087f5b',
    yellow: dark ? '#ffd43b' : '#946200',
    blue: dark ? blue : '#1864ab',
    magenta: dark ? '#da9cf5' : '#862e9c',
    cyan: dark ? '#99e9f2' : '#0b7285',
    white: dark ? '#dee2e6' : '#495057',
    brightBlack: muted,
    brightRed: dark ? '#ff8787' : '#e03131',
    brightGreen: dark ? '#8ce99a' : '#2b8a3e',
    brightYellow: dark ? '#ffe066' : '#a06a00',
    brightBlue: dark ? '#a5d8ff' : '#1971c2',
    brightMagenta: dark ? '#eebefa' : '#9c36b5',
    brightCyan: dark ? '#a5f3fc' : '#087f8c',
    brightWhite: foreground,
  }
}

function ensureThemeObserver(): void {
  if (themeObserver) return
  themeObserver = new MutationObserver(() => {
    const theme = terminalTheme()
    for (const runtime of instances.values()) runtime.term.options.theme = theme
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-mantine-color-scheme', 'data-theme', 'data-default-light-palette', 'class', 'style'],
  })
}

function ensureHiddenHost(): HTMLDivElement {
  if (hiddenHost && hiddenHost.isConnected) return hiddenHost
  const host = document.createElement('div')
  // Keep the container alive but invisible; height 0 so it never affects layout.
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden;visibility:hidden;pointer-events:none;'
  document.body.appendChild(host)
  hiddenHost = host
  return host
}

export function getOrCreateTerminalRuntime(id: string): RuntimeTerminal {
  const existing = instances.get(id)
  if (existing) return existing

  const container = document.createElement('div')
  container.className = 'lumina-terminal'
  container.style.width = '100%'
  container.style.height = '100%'
  container.style.position = 'absolute'
  container.style.inset = '0'
  container.style.overflow = 'hidden'
  container.style.background = 'transparent'

  const term = new Terminal({
    scrollback: MAX_SCROLLBACK,
    fontFamily: "source-code-pro, Menlo, Monaco, Consolas, 'Courier New', monospace",
    fontSize: 13,
    lineHeight: 1.15,
    cursorBlink: true,
    theme: terminalTheme(),
  })
  const fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(container)

  const rt: RuntimeTerminal = { id, term, fitAddon, container, exited: false, exitCode: 0 }
  instances.set(id, rt)
  ensureThemeObserver()

  // Forward user input to the PTY. This is the single pipe that makes typing reach the shell.
  term.onData((value) => {
    if (rt.exited) return
    const terminal = platform.terminal
    if (!terminal) return
    void terminal.write(id, value)
  })

  // Hidden by default; the view moves the container into the visible slot on mount.
  ensureHiddenHost().appendChild(container)
  return rt
}

/** Move the container into the visible slot and focus the terminal. */
export function attachTerminalContainer(rt: RuntimeTerminal, slot: HTMLElement): void {
  if (rt.container.parentElement !== slot) slot.appendChild(rt.container)
  rt.term.options.theme = terminalTheme()
  // xterm renders lazily; force a refit after it is back in the layout.
  requestAnimationFrame(() => {
    try {
      rt.fitAddon.fit()
    } catch {
      // container may be detached by rAF time; harmless
    }
    try {
      rt.term.focus()
    } catch {
      // already disposed
    }
  })
}

/** Detach the container back to the hidden host (panel closed/collapsed). */
export function detachTerminalContainer(rt: RuntimeTerminal): void {
  if (rt.container.parentElement === ensureHiddenHost()) return
  ensureHiddenHost().appendChild(rt.container)
}

/**
 * Move the container into the visible slot but keep focus where it belongs.
 * Called on every mount so keyboard input resumes after the container was hidden.
 */
export function syncTerminalContainer(rt: RuntimeTerminal, slot: HTMLElement): void {
  attachTerminalContainer(rt, slot)
}

export function disposeTerminalRuntime(id: string): void {
  const rt = instances.get(id)
  if (!rt) return
  try {
    rt.term.dispose()
  } catch {
    // already disposed
  }
  try {
    rt.container.remove()
  } catch {
    // already detached
  }
  instances.delete(id)
  if (instances.size === 0) {
    themeObserver?.disconnect()
    themeObserver = null
  }
}

/** Starts the single global subscription; idempotent. */
export function ensureTerminalDataSubscription(): void {
  if (subscriptionRef) return
  const terminal = platform.terminal
  if (!terminal) return

  const disposers: Array<() => void> = []

  disposers.push(
    terminal.onData(({ id, chunk }) => {
      const rt = instances.get(id)
      if (!rt || rt.exited) return
      try {
        rt.term.write(chunk)
      } catch {
        // container kept hidden; writes are still safe, drop the failure quietly
      }
    })
  )

  disposers.push(
    terminal.onExit(({ id, exitCode }) => {
      const rt = instances.get(id)
      if (!rt) return
      rt.exited = true
      rt.exitCode = exitCode ?? 0
      try {
        rt.term.write(`\r\n\x1b[90m[exited with code ${exitCode}]\x1b[0m\r\n`)
      } catch {
        // dropped
      }
    })
  )

  subscriptionRef = () => {
    for (const dispose of disposers) dispose()
  }
}

export function stopTerminalDataSubscription(): void {
  if (!subscriptionRef) return
  subscriptionRef()
  subscriptionRef = null
}

/** Look up the runtime for `id` without creating one. Returns undefined when absent. */
export function instances_lookup(id: string): RuntimeTerminal | undefined {
  return instances.get(id)
}

/** Exposed for tests: current runtime count. */
export function runtimeCount(): number {
  return instances.size
}
