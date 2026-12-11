/**
 * Contract between the renderer and the desktop terminal host (main process).
 *
 * Terminals are application-level objects: they live in the main process independent of
 * conversations and are shown as a lower section of the right-hand panel. The renderer owns no
 * process state; it forwards create/write/resize/rename/kill requests and renders the output
 * the main process broadcasts, one xterm instance per terminal.
 */

export const TERMINAL_CHANNELS = {
  create: 'terminal:create',
  write: 'terminal:write',
  resize: 'terminal:resize',
  rename: 'terminal:rename',
  kill: 'terminal:kill',
  list: 'terminal:list',
  /** Main -> renderer push of output chunks for a terminal. */
  data: 'terminal:data',
  /** Main -> renderer push that a terminal exited (or was killed). */
  exit: 'terminal:exit',
} as const

/** Shape of a live terminal as reported by the main process. */
export interface TerminalSessionInfo {
  id: string
  name: string
  /** Absolute working directory the shell was started in. */
  cwd: string
  /** Shell executable actually spawned (for diagnostics). */
  shell: string
}

export interface TerminalCreatePayload {
  id: string
  name: string
  /** When omitted, the main process falls back to the user's home directory. */
  cwd?: string
  /** Optional command line typed into the shell as soon as the process starts. */
  command?: string
}

export interface TerminalWritePayload {
  id: string
  data: string
}

export interface TerminalResizePayload {
  id: string
  cols: number
  rows: number
}

export interface TerminalRenamePayload {
  id: string
  name: string
}

export interface TerminalKillPayload {
  id: string
}

export interface TerminalDataPayload {
  id: string
  chunk: string
}

export interface TerminalExitPayload {
  id: string
  exitCode: number
  signal?: string
}

/** Limits enforced by the main process; the renderer validates the same bounds. */
export const TERMINAL_MAX_ID_LENGTH = 128
export const TERMINAL_MAX_NAME_LENGTH = 64
export const TERMINAL_WRITE_MAX_BYTES = 16 * 1024
export const TERMINAL_MAX_COLS = 1000
export const TERMINAL_MAX_ROWS = 1000

export function isValidTerminalId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= TERMINAL_MAX_ID_LENGTH && /^[\w.-]+$/.test(id)
}

export function isValidTerminalName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= TERMINAL_MAX_NAME_LENGTH
}

export function isValidTerminalCwd(cwd: unknown): cwd is string {
  return typeof cwd === 'string' && cwd.length > 0 && cwd.length <= 4096 && /^([A-Za-z]:[\\/]|[\\/]|\\\\)/.test(cwd)
}

export const TERMINAL_MAX_COMMAND_LENGTH = 4096

export function isValidTerminalCommand(command: unknown): command is string {
  return (
    typeof command === 'string' &&
    command.trim().length > 0 &&
    command.length <= TERMINAL_MAX_COMMAND_LENGTH
  )
}

export function isValidTerminalData(data: unknown): data is string {
  if (typeof data !== 'string' || data.length === 0) return false
  try {
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(data).length : data.length
    return bytes <= TERMINAL_WRITE_MAX_BYTES
  } catch {
    return false
  }
}

export function isValidTerminalDimensions(cols: unknown, rows: unknown): boolean {
  return (
    typeof cols === 'number' &&
    typeof rows === 'number' &&
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    cols >= 1 &&
    cols <= TERMINAL_MAX_COLS &&
    rows >= 1 &&
    rows <= TERMINAL_MAX_ROWS
  )
}
