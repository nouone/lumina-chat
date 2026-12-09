/**
 * On-disk execution logs for Programmatic Tool Calling.
 *
 * Every PTC execution gets one append-only text file under the configured log
 * root (userData/ptc-logs in production). The file records the program source,
 * every bridge call with its outcome, console output, and the final status, so
 * executions can be inspected after the fact. Intermediate tool results stay
 * out of the model context; this file is where they live.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const MAX_PTC_LOG_BYTES = 10 * 1024 * 1024
const PTC_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

let ptcLogRoot = path.join(tmpdir(), 'chatbox-ptc-logs')

export function configurePtcLogRoot(userDataPath: string): void {
  ptcLogRoot = path.join(userDataPath, 'ptc-logs')
}

export function getPtcLogRoot(): string {
  return ptcLogRoot
}

export function createPtcLogPath(toolCallId?: string): string {
  const now = Date.now()
  mkdirSync(ptcLogRoot, { recursive: true, mode: 0o700 })
  pruneStalePtcLogs({ now })
  const safeId = toolCallId?.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80) || 'program'
  return path.join(ptcLogRoot, `${safeId}-${randomUUID()}.log`)
}

function pruneStalePtcLogs(options: { now: number; root?: string }): void {
  const root = options.root ?? ptcLogRoot
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.endsWith('.log')) continue
    const filePath = path.join(root, entry)
    try {
      if (options.now - statSync(filePath).mtimeMs >= PTC_LOG_MAX_AGE_MS) rmSync(filePath, { force: true })
    } catch {
      // A vanished or locked file is not worth failing an execution over.
    }
  }
}

export class PtcExecutionLog {
  readonly path: string
  private bytes = 0
  private failed = false

  constructor(filePath: string) {
    // Do not name the parameter `path`: it would shadow the node:path import
    // below and make path.dirname() throw, silently disabling every append.
    this.path = filePath
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    } catch {
      this.failed = true
    }
  }

  append(line: string): void {
    if (this.failed || this.bytes >= MAX_PTC_LOG_BYTES) return
    try {
      appendFileSync(this.path, `${line}\n`, { mode: 0o600 })
      this.bytes += line.length + 1
    } catch {
      this.failed = true
    }
  }
}
