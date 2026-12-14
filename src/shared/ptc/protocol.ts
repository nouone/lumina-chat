/**
 * Wire types for Programmatic Tool Calling (PTC).
 *
 * A PTC execution runs one JavaScript program in an isolated VM (main process).
 * The program calls read_file / search_files / run_command as async functions;
 * every call is bridged over IPC to the renderer, which routes it through the
 * same tool implementations and approval machinery the standalone tools use.
 * Only the program's final result reaches the model; intermediate tool results
 * stay on the bridge and in the on-disk execution log.
 */

export const PTC_TOOLS = ['read_file', 'search_files', 'run_command'] as const
export type PtcToolName = (typeof PTC_TOOLS)[number]

export const PTC_DEFAULT_TIMEOUT_MS = 120_000
export const PTC_MAX_TIMEOUT_MS = 120_000
/** V8 old-space cap for the worker process, in MiB. */
export const PTC_WORKER_HEAP_MB = 256
/**
 * Watchdog window while a tool call is parked at an approval boundary: the user
 * may take minutes to answer, so the active-execution deadline is suspended.
 */
export const PTC_APPROVAL_WAIT_MS = 600_000
/** Absolute ceiling per execution, counting approval waits. */
export const PTC_MAX_WALL_CLOCK_MS = 1_800_000
/** Hard cap on tool invocations per execution, so a runaway loop cannot spam approvals. */
export const PTC_MAX_BRIDGE_CALLS = 200
/** Characters of one serialized bridge result the VM accepts before it is truncated. */
export const PTC_MAX_BRIDGE_RESULT_CHARS = 200_000
/** Characters of captured console output kept for the model result. */
export const PTC_MAX_CONSOLE_CHARS = 20_000
/** Characters of the program's final result kept for the model result. */
export const PTC_MAX_RESULT_CHARS = 50_000

/** Renderer to main: start one program execution. */
export interface PtcExecParams {
  executionId: string
  sessionId?: string
  toolCallId: string
  code: string
  timeoutMs?: number
}

/** Main to renderer: one tool invocation requested by the running program. */
export interface PtcBridgeRequest {
  executionId: string
  /** Unique per call within the execution; the renderer answers with this id. */
  callId: string
  /** Zero-based order of this call within the program, stable across replays. */
  callIndex: number
  tool: PtcToolName
  /** Raw input object for the target tool, exactly what its execute() receives. */
  input: unknown
}

/**
 * Approval-pause payload carried from a paused inner tool call back to the
 * outer execution, so generation can pause on the outer tool-call part and a
 * resume can re-attach the approval to the replayed bridge call.
 */
export interface PtcPausedInfo {
  /** Bridge call id the approval response must target (executionId#callIndex). */
  callId: string
  /** Error name of the paused tool: UserExecApprovalPausedError or CommandEscalationApprovalPausedError. */
  name: string
  /** Inner bridge call index that paused; the resume attaches the approval here. */
  callIndex: number
  tool: PtcToolName
  /** JSON of the paused call's input, used to match the replayed call. */
  inputJson: string
  command?: string
  workdir?: string
  retryOf?: string
  justification?: string
  explanation?: string
}

/** Renderer to main: answer one bridge request. */
export interface PtcBridgeResponseMessage {
  callId: string
  response: PtcBridgeResponse
}

/** Channel names for the bridge traffic between renderer and main. */
export const PTC_BRIDGE_RESPONSE_CHANNEL = 'sandbox:ptc-bridge-response'
export const PTC_BRIDGE_RESUME_CHANNEL = 'sandbox:ptc-bridge-resume'

export type PtcBridgeResponse =
  | { callId: string; ok: true; result: unknown }
  | { callId: string; ok: false; error: string; paused?: PtcPausedInfo }

export interface PtcUsage {
  bridgeCalls: number
  consoleChars: number
  durationMs: number
}

/** Main to renderer: final outcome of one execution. */
export type PtcExecOutcome =
  | {
      status: 'completed'
      /** Serialized final value of the program, already truncated. */
      result: string
      /** True when the serialized result was shortened. */
      resultTruncated: boolean
      consoleOutput: string
      consoleTruncated: boolean
      usage: PtcUsage
      logPath?: string
    }
  | {
      status: 'error'
      error: string
      consoleOutput: string
      consoleTruncated: boolean
      usage: PtcUsage
      logPath?: string
    }
  | {
      status: 'paused'
      paused: PtcPausedInfo
      consoleOutput: string
      consoleTruncated: boolean
      usage: PtcUsage
      logPath?: string
    }
  | { status: 'cancelled'; consoleOutput: string; consoleTruncated: boolean; usage: PtcUsage; logPath?: string }

/** Renderer to main: cancel a running execution (abort). */
export interface PtcCancelParams {
  executionId: string
}

/**
 * Renderer to main: attach to an execution that was suspended at an approval
 * boundary. Resolves with the final outcome once the resumed program finishes.
 */
export interface PtcAttachParams {
  executionId: string
}
