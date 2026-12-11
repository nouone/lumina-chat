import os from 'node:os'
import type { WebContents } from 'electron'
import * as pty from 'node-pty'
import type { IPty } from 'node-pty'
import { resolveWindowsPowerShell } from '../windows-powershell'
import {
  TERMINAL_CHANNELS,
  type TerminalSessionInfo,
} from '../../shared/terminal'

/**
 * Owns the application-level terminal sessions: one interactive shell per terminal id, spawned
 * by the main process and kept alive independent of the conversation the user is looking at.
 * The renderer receives output via the `terminal:data` push channel; it never owns any process.
 */

interface TerminalEntry {
  id: string
  name: string
  cwd: string
  /** Shell executable actually spawned, for diagnostics. */
  shell: string
  pty: IPty
  /** Renderer contents that receives this session's output pushes. */
  sender: WebContents | null
}

const sessions = new Map<string, TerminalEntry>()

export class TerminalStartError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TerminalStartError'
  }
}

function resolveShell(): { cmd: string; args: string[] } {
  if (process.platform === 'win32') {
    const resolution = resolveWindowsPowerShell()
    if (resolution) {
      return { cmd: resolution.cmd, args: ['-NoLogo'] }
    }
    return { cmd: 'cmd.exe', args: [] }
  }
  const shell =
    process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  return { cmd: shell, args: [] }
}

function getDefaultCwd(): string {
  try {
    const home = os.homedir()
    if (home) return home
  } catch {
    // fall through
  }
  return process.cwd()
}

function sendToRenderer(
  entry: TerminalEntry,
  channel: string,
  payload: Record<string, unknown>
): void {
  try {
    const sender = entry.sender
    if (!sender || sender.isDestroyed()) return
    sender.send(channel, payload)
  } catch {
    // the renderer is gone; a later create rebinds the sender.
  }
}

export function createTerminal(
  payload: { id: string; name: string; cwd?: string; command?: string },
  sender: WebContents
): TerminalSessionInfo {
  if (sessions.has(payload.id)) {
    throw new TerminalStartError(`Terminal already exists: ${payload.id}`)
  }
  const cwd = payload.cwd || getDefaultCwd()
  const { cmd, args } = resolveShell()
  let spawned: IPty
  try {
    spawned = pty.spawn(cmd, args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        // Force UTF-8 output on Windows so the xterm renderer sees clean bytes.
        ...(process.platform === 'win32'
          ? { PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8' }
          : {}),
      },
    })
  } catch (error) {
    throw new TerminalStartError(
      `Failed to start terminal: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  const entry: TerminalEntry = {
    id: payload.id,
    name: payload.name,
    cwd,
    shell: cmd,
    pty: spawned,
    sender,
  }
  sessions.set(payload.id, entry)

  spawned.onData((data) => {
    sendToRenderer(entry, TERMINAL_CHANNELS.data, { id: entry.id, chunk: data })
  })
  spawned.onExit(({ exitCode, signal }) => {
    sendToRenderer(entry, TERMINAL_CHANNELS.exit, {
      id: entry.id,
      exitCode,
      signal: signal || undefined,
    })
    sessions.delete(entry.id)
    entry.sender = null
    entry.pty = null as unknown as IPty
  })

  if (payload.command) {
    try {
      // Type the configured command line into the shell; the PTY queues it until the shell
      // starts reading stdin, so no readiness handshake is needed.
      spawned.write(`${payload.command}\r`)
    } catch {
      // the shell surfaces its own failure; keep the session interactive
    }
  }

  return { id: entry.id, name: entry.name, cwd: entry.cwd, shell: entry.shell }
}

export function writeTerminal(id: string, data: string): boolean {
  const entry = sessions.get(id)
  if (!entry) return false
  try {
    entry.pty.write(data)
    return true
  } catch {
    return false
  }
}

export function resizeTerminal(id: string, cols: number, rows: number): boolean {
  const entry = sessions.get(id)
  if (!entry) return false
  try {
    entry.pty.resize(cols, rows)
    return true
  } catch {
    return false
  }
}

export function renameTerminal(id: string, name: string): boolean {
  const entry = sessions.get(id)
  if (!entry) return false
  entry.name = name
  return true
}

export function killTerminal(id: string): boolean {
  const entry = sessions.get(id)
  if (!entry) return false
  sessions.delete(id)
  try {
    entry.pty.kill()
  } catch {
    // already dead
  }
  entry.pty = null as unknown as IPty
  entry.sender = null
  return true
}

export function listTerminals(): TerminalSessionInfo[] {
  return [...sessions.values()].map((entry) => ({
    id: entry.id,
    name: entry.name,
    cwd: entry.cwd,
    shell: entry.shell,
  }))
}

export function disposeAllTerminals(): void {
  for (const id of [...sessions.keys()]) {
    killTerminal(id)
  }
}

export { getDefaultCwd }
