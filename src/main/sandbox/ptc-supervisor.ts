/**
 * Process supervisor for Programmatic Tool Calling executions.
 *
 * Each execution runs in a dedicated worker OS process (assets/ptc/ptc-worker.mjs
 * via ELECTRON_RUN_AS_NODE) with a V8 heap cap. This supervisor owns the hard
 * guarantees the in-vm runner could not provide:
 *
 * - Hard deadlines: an active watchdog (timeoutMs, reset on every worker
 *   message) SIGKILLs the worker, so even a synchronous infinite loop dies.
 *   While a tool call is parked at an approval boundary the watchdog widens to
 *   PTC_APPROVAL_WAIT_MS, and an absolute wall-clock cap always applies.
 * - Memory limits: --max-old-space-size on the worker; an OOM exit surfaces the
 *   stderr tail as an error outcome.
 * - Cancellation: cancel SIGKILLs the worker immediately.
 * - Approval-boundary suspension: a paused bridge call keeps the worker and its
 *   VM realm alive; attach() re-attaches after the user answers and the program
 *   resumes from the parked instruction. Completed calls are not replayed.
 *
 * Kept free of Electron imports (paths, spawning and logging are injectable) so
 * it is unit-testable against real child processes.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import {
  PTC_APPROVAL_WAIT_MS,
  PTC_DEFAULT_TIMEOUT_MS,
  PTC_MAX_WALL_CLOCK_MS,
  PTC_WORKER_HEAP_MB,
  type PtcBridgeResponse,
  type PtcExecOutcome,
  type PtcExecParams,
  type PtcPausedInfo,
  type PtcToolName,
} from '../../shared/ptc/protocol'
import { createPtcLogPath, PtcExecutionLog } from './ptc-log'

export interface PtcExecutionLogLike {
  path: string
  append: (line: string) => void
}

export interface PtcSupervisorDeps {
  /** Absolute path to the worker script (plain ESM, runs under any Node). */
  resolveWorkerPath: () => string
  /** Injectable for tests; defaults to spawning process.execPath as Node. */
  spawnWorker?: (workerPath: string, execArgv: string[], onStderr: (chunk: string) => void) => ChildProcess
  /** Injectable for tests; defaults to writing under the configured log root. */
  createLog?: (toolCallId: string) => PtcExecutionLogLike
}

export interface PtcSupervisorHooks {
  /** Relay one in-program tool call to the renderer for permission-checked execution. */
  onBridgeRequest: (request: {
    executionId: string
    callId: string
    callIndex: number
    tool: PtcToolName
    input: unknown
  }) => void
}

/** What start() resolves with: a finished outcome, or the paused variant once the first call parks. */
export type PtcExecStartResult = PtcExecOutcome

interface ExecutionRecord {
  executionId: string
  child: ChildProcess
  log: PtcExecutionLogLike
  startedAt: number
  outcome: PtcExecOutcome | null
  outcomeResolve: ((outcome: PtcExecOutcome) => void) | null
  suspended: boolean
  suspendedCallId: string | null
  cancelRequested: boolean
  finished: boolean
  activeWatchdog: NodeJS.Timeout | null
  wallWatchdog: NodeJS.Timeout | null
  armActiveWatchdog: () => void
  kill: (reason: string, outcome?: 'cancelled' | 'error') => void
}

const STDERR_TAIL_LIMIT = 4000

function defaultSpawn(workerPath: string, execArgv: string[], onStderr: (chunk: string) => void): ChildProcess {
  const child = spawn(process.execPath, execArgv, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // Electron binaries run as plain Node under this flag; harmless under vitest/node.
      ELECTRON_RUN_AS_NODE: '1',
    },
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => onStderr(chunk))
  return child
}

export function buildPtcCallId(executionId: string, callIndex: number): string {
  return `${executionId}#${callIndex}`
}

export function parsePtcCallIndex(callId: string): number {
  const hash = callId.lastIndexOf('#')
  const index = hash === -1 ? Number.NaN : Number(callId.slice(hash + 1))
  return Number.isInteger(index) ? index : 0
}

export class PtcSupervisor {
  private executions = new Map<string, ExecutionRecord>()

  constructor(private deps: PtcSupervisorDeps) {}

  get activeCount(): number {
    return this.executions.size
  }

  /**
   * Start one execution. Resolves with the finished outcome, or with a paused
   * result once the first tool call parks at an approval boundary. The worker
   * process stays alive while paused; use attach() after the user answers.
   */
  async start(params: PtcExecParams, hooks: PtcSupervisorHooks): Promise<PtcExecStartResult> {
    const executionId = params.executionId
    if (this.executions.has(executionId)) {
      return syntheticOutcome(`execution ${executionId} is already running`)
    }

    const timeoutMs = Math.min(
      Math.max(Math.floor(params.timeoutMs ?? PTC_DEFAULT_TIMEOUT_MS), 1),
      PTC_DEFAULT_TIMEOUT_MS
    )
    const toolCallId = params.toolCallId || executionId
    const log = (this.deps.createLog ?? ((id: string) => new PtcExecutionLog(createPtcLogPath(id))))(toolCallId)
    log.append(`# PTC execution ${executionId}`)
    log.append(`# toolCallId=${toolCallId} sessionId=${params.sessionId ?? ''} timeoutMs=${timeoutMs}`)
    log.append('## program')
    log.append(params.code)
    log.append('## events')

    let stderrTail = ''
    const workerPath = this.deps.resolveWorkerPath()
    const child = (this.deps.spawnWorker ?? defaultSpawn)(
      workerPath,
      [`--max-old-space-size=${PTC_WORKER_HEAP_MB}`, workerPath],
      (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT)
      }
    )

    let resolveStart: (value: PtcExecStartResult) => void = () => {}
    const startPromise = new Promise<PtcExecStartResult>((resolve) => {
      resolveStart = resolve
    })

    const record: ExecutionRecord = {
      executionId,
      child,
      log,
      startedAt: Date.now(),
      outcome: null,
      outcomeResolve: null,
      suspended: false,
      suspendedCallId: null,
      cancelRequested: false,
      finished: false,
      activeWatchdog: null,
      wallWatchdog: null,
      armActiveWatchdog: () => {},
      kill: () => {},
    }
    this.executions.set(executionId, record)

    const finishExecution = (outcome: PtcExecOutcome) => {
      if (record.finished) return
      record.finished = true
      record.outcome = outcome
      if (record.activeWatchdog) clearTimeout(record.activeWatchdog)
      if (record.wallWatchdog) clearTimeout(record.wallWatchdog)
      record.log.append(`## outcome ${outcome.status}`)
      if (outcome.status === 'completed') record.log.append(outcome.result)
      if (outcome.status === 'error') record.log.append(outcome.error)
      if (outcome.consoleOutput) {
        record.log.append('## console')
        record.log.append(outcome.consoleOutput)
      }
      record.log.append(`## usage ${JSON.stringify(outcome.usage)}`)
      record.log.append(`## log ${record.log.path}`)
      this.executions.delete(executionId)
      const attached = record.outcomeResolve
      record.outcomeResolve = null
      attached?.(outcome)
      try {
        child.stdin?.end()
      } catch {
        // The worker may already be gone.
      }
      resolveStart({ ...outcome, logPath: record.log.path })
    }

    const killExecution = (reason: string, status: 'cancelled' | 'error' = 'cancelled') => {
      if (record.finished) return
      record.log.append(`killed: ${reason}`)
      try {
        void child.kill('SIGKILL')
      } catch {
        // Best effort; the exit handler reports the outcome.
      }
      const killed = {
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: Date.now() - record.startedAt },
      }
      finishExecution(
        status === 'error' ? { status: 'error', error: reason, ...killed } : { status: 'cancelled', ...killed }
      )
    }
    record.kill = killExecution

    // Watchdogs: the active window resets on every worker message; a suspension
    // widens it to the approval budget; the wall clock never resets.
    const armActiveWatchdog = () => {
      if (record.finished) return
      if (record.activeWatchdog) clearTimeout(record.activeWatchdog)
      record.activeWatchdog = setTimeout(() => killExecution(`timed out after ${timeoutMs}ms of inactivity`), timeoutMs)
    }
    const armApprovalWatchdog = () => {
      if (record.finished) return
      if (record.activeWatchdog) clearTimeout(record.activeWatchdog)
      record.activeWatchdog = setTimeout(
        () => killExecution(`approval wait exceeded ${PTC_APPROVAL_WAIT_MS}ms`),
        PTC_APPROVAL_WAIT_MS
      )
    }
    record.armActiveWatchdog = armActiveWatchdog
    armActiveWatchdog()
    record.wallWatchdog = setTimeout(
      () => killExecution(`wall clock exceeded ${PTC_MAX_WALL_CLOCK_MS}ms`),
      PTC_MAX_WALL_CLOCK_MS
    )

    child.on('error', (error) => {
      killExecution(`worker failed to start: ${error.message}`, 'error')
    })
    child.on('exit', (code, signal) => {
      if (record.finished) return
      const reason = record.cancelRequested
        ? 'cancelled by caller'
        : code === 0
          ? 'worker exited unexpectedly with status 0'
          : signal
            ? `worker killed by ${signal}`
            : `worker exited with status ${code}${stderrTail ? `: ${stderrTail.trim().slice(-500)}` : ''}`
      finishExecution(record.cancelRequested ? cancelledOutcome() : errorOutcome(reason))
    })

    let stdoutBuffer = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      let newline = stdoutBuffer.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        newline = stdoutBuffer.indexOf('\n')
        if (!line) continue
        let message: Record<string, unknown>
        try {
          message = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        handleWorkerMessage(record, message, {
          hooks,
          finishExecution,
          resolveStart,
          armActiveWatchdog,
          armApprovalWatchdog,
        })
      }
    })

    try {
      child.stdin?.write(`${JSON.stringify({ type: 'run', executionId, code: params.code })}\n`)
    } catch {
      // The exit handler reports the outcome.
    }
    return startPromise
  }

  /** Relay the renderer's answer to a pending bridge call. */
  respondBridge(callId: string, response: PtcBridgeResponse): boolean {
    const record = this.findByCallId(callId)
    if (!record || record.finished) return false
    const callIndex = parsePtcCallIndex(callId)
    if (!response.ok && response.paused) {
      record.suspended = true
      record.suspendedCallId = callId
    }
    record.child.stdin?.write(`${JSON.stringify({ type: 'bridge-response', callIndex, response })}\n`)
    record.log.append(`bridge ${callId} <- ${response.ok ? 'ok' : response.paused ? 'paused' : 'error'}`)
    return true
  }

  /**
   * Deliver the post-approval result for a suspended call: the worker resolves
   * the parked tool call and the program continues from the parked instruction.
   */
  resumeBridgedCall(callId: string, response: PtcBridgeResponse): boolean {
    const record = this.findByCallId(callId)
    if (!record || record.finished) return false
    const callIndex = parsePtcCallIndex(callId)
    record.child.stdin?.write(`${JSON.stringify({ type: 'bridge-resume', callIndex, response })}\n`)
    record.log.append(`resume -> bridge ${callId} ${response.ok ? 'ok' : 'error'}`)
    record.armActiveWatchdog()
    return true
  }

  /** Attach to a suspended execution; resolves with the final outcome. */
  attach(executionId: string): Promise<PtcExecOutcome> {
    const record = this.executions.get(executionId)
    if (!record || record.finished) {
      return Promise.resolve(record?.outcome ?? syntheticOutcome(`execution ${executionId} is not active`))
    }
    record.suspended = false
    record.suspendedCallId = null
    record.armActiveWatchdog()
    return new Promise<PtcExecOutcome>((resolve) => {
      record.outcomeResolve = resolve
    })
  }

  cancel(executionId: string): boolean {
    const record = this.executions.get(executionId)
    if (!record || record.finished) return false
    record.cancelRequested = true
    record.log.append('cancel requested')
    record.kill('cancelled by caller')
    return true
  }

  killAll(): void {
    for (const record of [...this.executions.values()]) {
      try {
        void record.child.kill('SIGKILL')
      } catch {
        // Best effort during shutdown.
      }
    }
    this.executions.clear()
  }

  private findByCallId(callId: string): ExecutionRecord | null {
    for (const record of this.executions.values()) {
      if (callId.startsWith(`${record.executionId}#`)) return record
    }
    return null
  }
}

interface WorkerMessageHandling {
  hooks: PtcSupervisorHooks
  finishExecution: (outcome: PtcExecOutcome) => void
  resolveStart: (value: PtcExecStartResult) => void
  armActiveWatchdog: () => void
  armApprovalWatchdog: () => void
}

function handleWorkerMessage(
  record: ExecutionRecord,
  message: Record<string, unknown>,
  handling: WorkerMessageHandling
): void {
  const { type } = message as { type?: string }
  switch (type) {
    case 'ready':
      return
    case 'log': {
      const line = typeof message.line === 'string' ? message.line : String(message.line ?? '')
      record.log.append(line)
      handling.armActiveWatchdog()
      return
    }
    case 'bridge-request': {
      const callIndex = Number(message.callIndex)
      const callId = buildPtcCallId(record.executionId, callIndex)
      record.log.append(`bridge ${callId} -> renderer ${String(message.tool ?? '')}`)
      handling.hooks.onBridgeRequest({
        executionId: record.executionId,
        callId,
        callIndex,
        tool: message.tool as PtcToolName,
        input: message.input,
      })
      handling.armActiveWatchdog()
      return
    }
    case 'suspended': {
      record.suspended = true
      record.suspendedCallId =
        typeof message.callId === 'string'
          ? message.callId
          : buildPtcCallId(record.executionId, Number(message.callIndex))
      const paused = (message.paused ?? {}) as PtcPausedInfo
      handling.armApprovalWatchdog()
      handling.resolveStart({
        status: 'paused',
        paused: { ...paused, callId: record.suspendedCallId },
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: Date.now() - record.startedAt },
        logPath: record.log.path,
      })
      return
    }
    case 'resumed':
      record.suspended = false
      record.suspendedCallId = null
      handling.armActiveWatchdog()
      return
    case 'outcome': {
      const outcome = message.outcome as PtcExecOutcome
      if (record.suspended) {
        // The start promise already delivered the suspension; hand the final
        // outcome to whoever attached.
        const attached = record.outcomeResolve
        record.outcomeResolve = null
        attached?.(outcome)
        return
      }
      handling.finishExecution(outcome)
      return
    }
    default:
      return
  }
}

function cancelledOutcome(): PtcExecOutcome {
  return {
    status: 'cancelled',
    consoleOutput: '',
    consoleTruncated: false,
    usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
  }
}

function errorOutcome(error: string): PtcExecOutcome {
  return {
    status: 'error',
    error,
    consoleOutput: '',
    consoleTruncated: false,
    usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
  }
}

function syntheticOutcome(error: string): PtcExecOutcome {
  return errorOutcome(error)
}
