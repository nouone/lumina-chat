/**
 * Slice 7g pass 4: main-host PTC bridge orchestration.
 *
 * Wraps PtcSupervisor so the main-host run service drives `run_program` in
 * process (no sandbox:ptc-* IPC). The worker can issue concurrent bridge calls
 * (Promise.all), so requests are SERIALIZED per execution: at most one bridge
 * call is being dispatched at a time and the rest wait in arrival order. At
 * most one parked approval request exists per execution; while parked, later
 * bridge requests queue behind it and are drained after the resume.
 */

import type { BasicChatApprovalUiPayload } from '@shared/basic-chat-approvals'
import type {
  PtcBridgeRequest,
  PtcBridgeResponse,
  PtcExecOutcome,
  PtcExecParams,
  PtcPausedInfo,
  PtcToolName,
} from '@shared/ptc/protocol'
import type { PtcSupervisor } from '../sandbox/ptc-supervisor'

export type PtcInnerDispatchResult =
  | { status: 'allowed'; result: unknown }
  | { status: 'denied'; error: string }
  | { status: 'paused'; payload: BasicChatApprovalUiPayload; pause: PtcPausedInfo }

export type PtcInnerDispatch = (request: PtcBridgeRequest) => Promise<PtcInnerDispatchResult>

export type MainPtcRunResult =
  | { status: 'outcome'; outcome: PtcExecOutcome }
  | {
      status: 'paused'
      executionId: string
      callId: string
      callIndex: number
      tool: PtcToolName
      input: Record<string, unknown>
    }

interface ParkedCall {
  request: PtcBridgeRequest
}

interface ExecutionState {
  executionId: string
  dispatch: PtcInnerDispatch
  queue: PtcBridgeRequest[]
  /** True while one bridge request is being dispatched (never two). */
  busy: boolean
  /** The parked approval-boundary call; at most one per execution. */
  parked: ParkedCall | null
  /** Resolves the waiting resume() when the next pause is reached. */
  pauseReached: ((result: MainPtcRunResult) => void) | null
  finished: boolean
}

export class MainPtcHost {
  private readonly executions = new Map<string, ExecutionState>()

  constructor(private readonly supervisor: PtcSupervisor) {}

  /** Parked nested requests across executions; a test hook for the one-parked guarantee. */
  get parkedCount(): number {
    let count = 0
    for (const state of this.executions.values()) if (state.parked) count++
    return count
  }

  async start(params: PtcExecParams, dispatch: PtcInnerDispatch): Promise<MainPtcRunResult> {
    if (this.executions.has(params.executionId)) {
      return {
        status: 'outcome',
        outcome: syntheticError(`execution ${params.executionId} is already running`),
      }
    }
    const state: ExecutionState = {
      executionId: params.executionId,
      dispatch,
      queue: [],
      busy: false,
      parked: null,
      pauseReached: null,
      finished: false,
    }
    this.executions.set(params.executionId, state)
    const started = await this.supervisor.start(params, {
      onBridgeRequest: (request) => this.enqueue(state, request),
    })
    if (started.status === 'paused') {
      const parked = state.parked
      if (parked) return pausedResult(state, parked.request)
      this.finish(state)
      return { status: 'outcome', outcome: started }
    }
    this.finish(state)
    return { status: 'outcome', outcome: started }
  }

  /**
   * Delivers the reviewed result for the parked bridge call, attaches to the
   * execution and routes further bridge calls until the program finishes or
   * pauses again for a second approval.
   */
  async resume(executionId: string, callId: string, response: PtcBridgeResponse): Promise<MainPtcRunResult> {
    const state = this.executions.get(executionId)
    if (!state || state.finished) {
      // The worker died with the previous process: never replay the program.
      return { status: 'outcome', outcome: await this.supervisor.attach(executionId) }
    }
    if (!state.parked || state.parked.request.callId !== callId) {
      return {
        status: 'outcome',
        outcome: syntheticError(`bridge call ${callId} is not parked`),
      }
    }
    state.parked = null
    const attached = this.supervisor.attach(executionId)
    const paused = new Promise<MainPtcRunResult>((resolve) => {
      state.pauseReached = resolve
    })
    if (!this.supervisor.resumeBridgedCall(callId, response)) {
      state.pauseReached = null
      this.finish(state)
      return { status: 'outcome', outcome: await attached }
    }
    // Calls queued behind the parked one (concurrent worker calls) drain now.
    this.pump(state)
    const result = await Promise.race([
      attached.then((outcome): MainPtcRunResult => ({ status: 'outcome', outcome })),
      paused,
    ])
    state.pauseReached = null
    if (result.status === 'outcome') this.finish(state)
    return result
  }

  /** Cancels an execution (deny, expiry, invalidation): the queue is dropped. */
  cancel(executionId: string): boolean {
    const state = this.executions.get(executionId)
    if (!state) return false
    state.parked = null
    state.queue = []
    this.finish(state)
    return this.supervisor.cancel(executionId)
  }

  private enqueue(state: ExecutionState, request: PtcBridgeRequest): void {
    if (state.finished) return
    state.queue.push(request)
    this.pump(state)
  }

  private pump(state: ExecutionState): void {
    if (state.finished || state.busy || state.parked) return
    const request = state.queue.shift()
    if (!request) return
    if (state.busy) throw new Error('PTC bridge invariant violated: two calls in flight for one execution')
    state.busy = true
    void this.handle(state, request)
  }

  private async handle(state: ExecutionState, request: PtcBridgeRequest): Promise<void> {
    let result: PtcInnerDispatchResult
    try {
      result = await state.dispatch(request)
    } catch (error) {
      result = { status: 'denied', error: error instanceof Error ? error.message : String(error) }
    }
    state.busy = false
    if (state.finished) return
    if (result.status === 'paused') {
      if (state.parked) throw new Error('PTC bridge invariant violated: two parked calls for one execution')
      state.parked = { request }
      this.supervisor.respondBridge(request.callId, {
        callId: request.callId,
        ok: false,
        error: 'Approval required',
        paused: result.pause,
      })
      const notify = state.pauseReached
      state.pauseReached = null
      notify?.(pausedResult(state, request))
      return
    }
    if (result.status === 'allowed') {
      this.supervisor.respondBridge(request.callId, { callId: request.callId, ok: true, result: result.result ?? null })
    } else {
      this.supervisor.respondBridge(request.callId, { callId: request.callId, ok: false, error: result.error })
    }
    this.pump(state)
  }

  private finish(state: ExecutionState): void {
    state.finished = true
    state.parked = null
    state.queue = []
    this.executions.delete(state.executionId)
  }
}

function pausedResult(state: ExecutionState, request: PtcBridgeRequest): MainPtcRunResult {
  return {
    status: 'paused',
    executionId: state.executionId,
    callId: request.callId,
    callIndex: request.callIndex,
    tool: request.tool,
    input: request.input && typeof request.input === 'object' && !Array.isArray(request.input)
      ? (request.input as Record<string, unknown>)
      : {},
  }
}

function syntheticError(error: string): PtcExecOutcome {
  return {
    status: 'error',
    error,
    consoleOutput: '',
    consoleTruncated: false,
    usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
  }
}

/** Build the worker-facing paused info from the persisted approval payload. */
export function ptcPausedInfoFor(input: {
  payload: BasicChatApprovalUiPayload
  callId: string
  callIndex: number
  tool: PtcToolName
  args: Record<string, unknown>
}): PtcPausedInfo {
  const inputJson = JSON.stringify(input.args ?? {})
  if (input.payload.type === 'command_escalation_approval') {
    return {
      name: 'CommandEscalationApprovalPausedError',
      callId: input.callId,
      callIndex: input.callIndex,
      tool: input.tool,
      inputJson,
      command: input.payload.command,
      workdir: input.payload.workdir,
      retryOf: input.payload.retryOf,
      justification: input.payload.justification,
    }
  }
  if (input.payload.type === 'user_exec_approval') {
    return {
      name: 'UserExecApprovalPausedError',
      callId: input.callId,
      callIndex: input.callIndex,
      tool: input.tool,
      inputJson,
      command: input.payload.command,
      ...(input.payload.workdir !== undefined ? { workdir: input.payload.workdir } : {}),
      ...(input.payload.explanation !== undefined ? { explanation: input.payload.explanation } : {}),
    }
  }
  return { name: 'UserExecApprovalPausedError', callId: input.callId, callIndex: input.callIndex, tool: input.tool, inputJson }
}
