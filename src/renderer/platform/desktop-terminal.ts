import type { ElectronIPC } from '@shared/electron-types'
import type {
  TerminalSessionInfo,
} from '@shared/terminal'

/**
 * Renderer-facing terminal bridge. One instance per terminal; the main process owns the processes
 * and outlives panel state. All methods are fire-and-forget over strict channels.
 */
export interface Terminal {
  create(id: string, name: string, cwd?: string, command?: string): Promise<TerminalSessionInfo | null>
  write(id: string, data: string): Promise<boolean>
  resize(id: string, cols: number, rows: number): Promise<boolean>
  rename(id: string, name: string): Promise<boolean>
  kill(id: string): Promise<boolean>
  list(): Promise<TerminalSessionInfo[]>
  onData(callback: (payload: { id: string; chunk: string }) => void): () => void
  onExit(callback: (payload: { id: string; exitCode: number; signal?: string }) => void): () => void
}

export class DesktopTerminal implements Terminal {
  private readonly ipc: ElectronIPC

  constructor(ipc: ElectronIPC) {
    this.ipc = ipc
  }

  async create(id: string, name: string, cwd?: string, command?: string): Promise<TerminalSessionInfo | null> {
    try {
      const payload: { id: string; name: string; cwd?: string; command?: string } = { id, name }
      if (cwd) payload.cwd = cwd
      if (command) payload.command = command
      const result = await this.ipc.terminal.create(payload)
      return result?.info ?? null
    } catch {
      return null
    }
  }

  async write(id: string, data: string): Promise<boolean> {
    try {
      const result = await this.ipc.terminal.write({ id, data })
      return Boolean(result?.ok)
    } catch {
      return false
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<boolean> {
    try {
      const result = await this.ipc.terminal.resize({ id, cols, rows })
      return Boolean(result?.ok)
    } catch {
      return false
    }
  }

  async rename(id: string, name: string): Promise<boolean> {
    try {
      const result = await this.ipc.terminal.rename({ id, name })
      return Boolean(result?.ok)
    } catch {
      return false
    }
  }

  async kill(id: string): Promise<boolean> {
    try {
      const result = await this.ipc.terminal.kill({ id })
      return Boolean(result?.ok)
    } catch {
      return false
    }
  }

  async list(): Promise<TerminalSessionInfo[]> {
    try {
      const result = await this.ipc.terminal.list()
      return result?.terminals ?? []
    } catch {
      return []
    }
  }

  onData(callback: (payload: { id: string; chunk: string }) => void): () => void {
    return this.ipc.terminal.onData(callback)
  }

  onExit(callback: (payload: { id: string; exitCode: number; signal?: string }) => void): () => void {
    return this.ipc.terminal.onExit(callback)
  }
}
