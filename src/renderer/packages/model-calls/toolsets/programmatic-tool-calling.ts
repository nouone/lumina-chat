/**
 * Programmatic Tool Calling (PTC), Phase 1.
 *
 * Exposes one tool, run_program. The model writes a JavaScript program; it runs
 * in an isolated VM inside a dedicated worker OS process (see
 * src/main/sandbox/ptc-supervisor.ts) where read_file, search_files and
 * run_command are available as async functions. Every invocation inside the
 * program is bridged back to this renderer module and routed through the exact
 * execute() implementations of the standalone tools, so path rules, sandbox
 * routing, whitelists, AI auto-approval and user approval all behave exactly as
 * they do for direct tool calls. Only the program's final result reaches the
 * model; intermediate results stay on the bridge and in the on-disk log.
 *
 * Approval boundary: when an inner call pauses for user approval, the worker
 * process and its VM realm stay parked on that instruction. The generation
 * pauses on this tool-call part; after the user answers, the approved call is
 * re-invoked here with the approval context, its result is delivered back into
 * the parked worker, and the program continues. Completed tool calls are never
 * replayed.
 */

import {
  PTC_MAX_TIMEOUT_MS,
  type PtcBridgeRequest,
  type PtcBridgeResponse,
  type PtcExecOutcome,
  type PtcExecParams,
  type PtcPausedInfo,
  type PtcToolName,
} from '@shared/ptc/protocol'
import { ToolPolicyError } from '@shared/tool-admission'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { CommandEscalationApprovalPausedError, UserExecApprovalPausedError } from '@/packages/user-exec-approval'
import { asRecord, stringField, toTextModelOutput } from './model-output'
import { clearPtcProgress, recordPtcOperation } from './ptc-progress'

interface BridgeToolExecuteContext {
  toolCallId?: string
  abortSignal?: AbortSignal
  approved?: boolean
  approvalWorkdir?: string
  approvalRetryOf?: string
}

export interface ProgrammaticToolCallingContext {
  sessionId?: string
  /** The already-built standalone tools whose execute() closures handle every bridge call. */
  tools: Partial<Record<PtcToolName, ToolSet[string]>>
  exec: (params: PtcExecParams) => Promise<PtcExecOutcome>
  attach: (params: { executionId: string }) => Promise<PtcExecOutcome>
  cancel?: (params: { executionId: string }) => Promise<{ cancelled: boolean }>
  onBridgeRequest: (callback: (request: PtcBridgeRequest) => void) => () => void
  sendBridgeResponse: (message: { callId: string; response: PtcBridgeResponse }) => void
  sendBridgeResume: (message: { callId: string; response: PtcBridgeResponse }) => void
}

/** An execution suspended at an approval boundary, awaiting the user's answer. */
interface PausedExecution {
  executionId: string
  callId: string
  callIndex: number
  tool: PtcToolName
  input: unknown
  inputJson: string
  approvalWorkdir?: string
  retryOf?: string
  justification?: string
}

/** Normalize a thrown value into the pause payload the protocol carries. */
function extractPausedInfo(
  error: unknown
): { name: string; command?: string; workdir?: string; retryOf?: string; justification?: string; explanation?: string } | null {
  if (error instanceof UserExecApprovalPausedError) {
    return { name: error.name, command: error.command, workdir: error.workdir, explanation: error.explanation }
  }
  if (error instanceof CommandEscalationApprovalPausedError) {
    return {
      name: error.name,
      command: error.command,
      workdir: error.workdir,
      retryOf: error.retryOf,
      justification: error.justification,
    }
  }
  return null
}

function formatProgrammaticOutput(output: unknown): string {
  const record = asRecord(output)
  if (!record) return String(output)
  const policyDenial = stringField(record, 'policyDenial')
  const error = stringField(record, 'error')
  if (error && record.status !== 'completed') {
    const sections = [...(policyDenial ? [policyDenial] : []), `Program error: ${error}`]
    const consoleOutput = stringField(record, 'consoleOutput')
    if (consoleOutput) sections.push(`Program output:\n${consoleOutput}`)
    const logPath = stringField(record, 'logPath')
    if (logPath) sections.push(`Execution log: ${logPath}`)
    return sections.join('\n\n')
  }
  const sections: string[] = policyDenial ? [policyDenial] : []
  const result = stringField(record, 'result')
  if (record.cancelled === true) sections.push('Program cancelled.')
  else if (result) {
    sections.push(`Program result:\n${result}${record.resultTruncated === true ? '\n(result was truncated)' : ''}`)
  } else sections.push('Program result: (no value returned)')
  const consoleOutput = stringField(record, 'consoleOutput')
  if (consoleOutput) {
    sections.push(
      `Program output:\n${consoleOutput}${record.consoleTruncated === true ? '\n(output was truncated)' : ''}`
    )
  }
  const usage = asRecord(record.usage)
  const bridgeCalls = usage ? numberOrNull(usage.bridgeCalls) : null
  const durationMs = usage ? numberOrNull(usage.durationMs) : null
  if (bridgeCalls !== null && durationMs !== null) {
    sections.push(`Execution: ${bridgeCalls} tool call(s) in ${durationMs} ms`)
  }
  const logPath = stringField(record, 'logPath')
  if (logPath) sections.push(`Execution log: ${logPath}`)
  return sections.join('\n\n')
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Agent-facing tool-selection guidance, injected into the session instructions
 * next to the toolset whenever run_program is registered. Kept here (beside
 * the tool it describes) and exported so tests and verification harnesses can
 * assert the exact text the model receives.
 */
export const PTC_TOOL_SELECTION_INSTRUCTIONS = `
## Choosing Between Tools: run_program vs direct tools
Default to the direct tools (read_file, search_files, run_command, ...) for simple, isolated operations: a single lookup, one file read, one command.
Use run_program for everything multi-step. Decision rule: if the work needs three or more tool operations, run it as ONE program instead of a chain of single-tool turns.
- Multi-step investigation: explore, then read, then verify. Repository verification (build + test + lint, git status/log/diff, dependency checks) is one program, not a sequence of turns.
- Batch operations: loops over files, checking many paths, repeated commands, bulk processing.
- Repository exploration and dependency tracing: find X, then read where it is used, then read those.
- Log or bulk data processing where only the filtered or final answer matters.
Never emit a long series of individual single-operation turns for work one program could finish. If you notice yourself making sequential single-tool calls that form one investigation, stop and wrap the remaining work in run_program.
`

export function buildProgrammaticToolCallingTool(context: ProgrammaticToolCallingContext): {
  tool: ToolSet[string]
  description: string
} {
  /** Suspended executions keyed by the outer tool-call id, so a resume lands on the same worker. */
  const pausedExecutions = new Map<string, PausedExecution>()
  const policyDenials = new Map<string, string>()

  function completedResult(outerToolCallId: string, outcome: Exclude<PtcExecOutcome, { status: 'paused' }>) {
    const policyDenial = policyDenials.get(outerToolCallId)
    return { ...toModelFacingResult(outcome), ...(policyDenial ? { policyDenial } : {}) }
  }

  const description = `
## Programmatic Tool Calling
One \`run_program\` call replaces a whole chain of direct tool calls: the program's \`read_file\`, \`search_files\` and \`run_command\` calls bridge back through the same permissions, approvals and path rules as the standalone tools, and only the program's final result enters the conversation.
Decision rule: if the work needs three or more tool operations, put it in ONE run_program. Emitting a long series of single-tool turns for work one program could finish is the wrong shape.
Prefer \`run_program\` without being asked whenever the task involves any of:
- Multi-step investigation or repository verification (explore, read, then check: build/test/lint, git status/log/diff, dependency tracing). Any plan you would run as 3+ sequential tool calls belongs in one program.
- Batch or repetitive operations (loops over files, checking many paths, repeated commands, bulk processing).
- Multiple file searches or reads (two or more files, or many matches).
- Log analysis or bulk data processing across files.
- Work whose intermediate results are large and only the filtered or final answer matters.
Keep the standalone tools for simple, isolated operations: a single lookup, one file read, one command. Do not wrap a trivial one-call task in run_program.
The program receives async \`read_file\`, \`search_files\` and \`run_command\` functions with the same arguments, path rules and approval policies as the standalone tools.
- Write an async JavaScript program and \`return\` one final value; that value and the program's console output are all you receive back.
- Intermediate tool results never enter the conversation. Print progress sparingly with console.log; it is kept with the final result and in the execution log.
- Each tool call is subject to the session approval policy. A call that needs user approval pauses the whole program; after the answer the program continues from that exact point, and completed calls are not repeated.
- Limits: ${PTC_MAX_TIMEOUT_MS / 1000}s maximum runtime, bounded tool-call count and output sizes.
`

  const tool: ToolSet[string] = {
    description:
      'Run a JavaScript program with read_file, search_files and run_command as async functions. ' +
      'Use it for any multi-step work: multi-step investigation, repository verification (build/test/lint, git checks), ' +
      'batch or repetitive operations, multi-file searches or reads, and log or bulk data processing. ' +
      'If the work needs three or more tool operations, write ONE program instead of a chain of single-tool calls; ' +
      'only the final result enters the conversation. ' +
      'Keep the standalone tools for simple, isolated operations: one lookup, one file read, one command. ' +
      'Every call inside the program goes through the normal tool permissions and approval flow.',
    inputSchema: validatedToolSchema({
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'Async JavaScript program body. Use await read_file({file_path, offset?, limit?}), ' +
            'await search_files({path, query, regex?, include?}), await run_command({command, workdir?, output_filter?}). ' +
            'Return the final value; console.log for progress.',
        },
        timeout: {
          type: 'number',
          description: `Timeout in milliseconds (default and maximum: ${PTC_MAX_TIMEOUT_MS}).`,
        },
      },
      required: ['code'],
      additionalProperties: false,
    }),
    execute: async (rawInput, toolOptions) => {
      const input = rawInput as { code: string; timeout?: number }
      const outerToolCallId = toolOptions.toolCallId
      if (typeof input?.code !== 'string' || !input.code.trim()) {
        return { error: 'code must be a non-empty string' }
      }

      const approvalContext = toolOptions as typeof toolOptions & { approved?: boolean }
      if (approvalContext.approved === true) {
        return resumePausedExecution(outerToolCallId, toolOptions)
      }
      if (!context.exec) return { error: 'Programmatic tool calling is not available on this platform.' }

      const executionId = `ptc-${outerToolCallId}-${Date.now().toString(36)}`
      const params: PtcExecParams = {
        executionId,
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        toolCallId: outerToolCallId,
        code: input.code,
        ...(typeof input.timeout === 'number' && input.timeout > 0
          ? { timeoutMs: Math.min(Math.floor(input.timeout), PTC_MAX_TIMEOUT_MS) }
          : {}),
      }

      const cancelExecution = () => {
        void context.cancel?.({ executionId }).catch(() => {})
      }
      toolOptions.abortSignal?.addEventListener('abort', cancelExecution, { once: true })

      const unsubscribe = context.onBridgeRequest((request) => {
        if (request.executionId !== executionId) return
        void routeBridgeRequest(outerToolCallId, executionId, toolOptions.abortSignal, request)
      })

      let pausedHere = false
      try {
        const outcome = await context.exec(params)
        if (outcome.status === 'paused') {
          // Keep the recorded progress: the approval step names how far the program got.
          pausedHere = true
          pausedExecutions.set(outerToolCallId, {
            executionId,
            callId: outcome.paused.callId,
            callIndex: outcome.paused.callIndex,
            tool: outcome.paused.tool,
            input: parseInputJson(outcome.paused.inputJson),
            inputJson: outcome.paused.inputJson,
            ...(outcome.paused.workdir !== undefined ? { approvalWorkdir: outcome.paused.workdir } : {}),
            ...(outcome.paused.retryOf !== undefined ? { retryOf: outcome.paused.retryOf } : {}),
            ...(outcome.paused.justification !== undefined ? { justification: outcome.paused.justification } : {}),
          })
          throw toPauseError(outerToolCallId, outcome.paused)
        }
        return completedResult(outerToolCallId, outcome)
      } finally {
        unsubscribe()
        toolOptions.abortSignal?.removeEventListener('abort', cancelExecution)
        if (!pausedHere) {
          policyDenials.delete(outerToolCallId)
          clearPtcProgress(outerToolCallId)
        }
      }
    },
    toModelOutput: toTextModelOutput(formatProgrammaticOutput),
  }

  /**
   * Route one bridge request to the registered tool and answer the worker.
   *
   * Shared by the initial execution (subscribed while the program runs) and
   * the approval resume: the program keeps running after the approved call
   * answers, and any further in-program calls must reach the tools through the
   * resume's own subscription. Without it those requests arrive at no
   * listener, the worker parks waiting for a response, and its watchdog kills
   * the execution.
   */
  async function routeBridgeRequest(
    outerToolCallId: string,
    executionId: string,
    abortSignal: AbortSignal | undefined,
    request: PtcBridgeRequest
  ): Promise<void> {
    // Observation only: the transcript's running step counts bridged operations.
    recordPtcOperation(outerToolCallId, request.tool)
    const respond = (response: PtcBridgeResponse) => {
      try {
        context.sendBridgeResponse({ callId: request.callId, response })
      } catch {
        // The execution is gone; the worker's watchdog reports it.
      }
    }
    const target = context.tools[request.tool]
    if (!target?.execute) {
      // An unregistered tool answers as a denial error string INTO the program
      // (same contract as the Judge read-only proxy), never a runtime failure:
      // the program must be able to learn what to use instead and continue.
      respond({
        callId: request.callId,
        ok: false,
        error: `${request.tool} is not available in this toolset; the call was not executed. Use the tools this toolset provides instead. Do not retry this call.`,
      })
      return
    }
    const toolOptionsForCall: BridgeToolExecuteContext = {
      toolCallId: `${executionId}#ptc-${request.callIndex}`,
      ...(abortSignal ? { abortSignal } : {}),
    }
    try {
      const execute = target.execute as (callInput: unknown, callOptions: BridgeToolExecuteContext) => Promise<unknown>
      const result = await execute(request.input, toolOptionsForCall)
      respond({ callId: request.callId, ok: true, result: result ?? null })
    } catch (error: unknown) {
      if (error instanceof ToolPolicyError && !policyDenials.has(outerToolCallId)) {
        policyDenials.set(outerToolCallId, error.message)
      }
      const paused = extractPausedInfo(error)
      if (paused) {
        const inputJson = JSON.stringify(request.input ?? null)
        respond({
          callId: request.callId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          paused: {
            ...paused,
            callId: request.callId,
            callIndex: request.callIndex,
            tool: request.tool,
            inputJson,
          },
        })
        return
      }
      respond({
        callId: request.callId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * The generation flow re-executes this tool with approved=true after the user
   * answers. Deliver that answer into the parked worker call and re-attach to
   * the same execution; nothing before the approval point runs again.
   */
  async function resumePausedExecution(
    outerToolCallId: string,
    toolOptions: { toolCallId: string; abortSignal?: AbortSignal }
  ): Promise<unknown> {
    const paused = pausedExecutions.get(outerToolCallId)
    if (!paused) {
      return { error: 'No suspended run_program execution is waiting for approval.' }
    }
    pausedExecutions.delete(outerToolCallId)

    const target = context.tools[paused.tool]
    if (!target?.execute || !context.attach) {
      return { error: `Cannot resume: tool ${paused.tool} or attach is unavailable.` }
    }

    const attachPromise = context.attach({ executionId: paused.executionId })
    const cancelOnAbort = () => {
      void context.cancel?.({ executionId: paused.executionId }).catch(() => {})
    }
    toolOptions.abortSignal?.addEventListener('abort', cancelOnAbort, { once: true })

    // The program continues after the approved call answers: route any further
    // in-program calls through the tools again, or they would reach no
    // listener and the worker would park until its watchdog kills it.
    const unsubscribe = context.onBridgeRequest((request) => {
      if (request.executionId !== paused.executionId) return
      void routeBridgeRequest(outerToolCallId, paused.executionId, toolOptions.abortSignal, request)
    })

    let pausedHere = false
    try {
      const execute = target.execute as (callInput: unknown, callOptions: BridgeToolExecuteContext) => Promise<unknown>
      const resumeOptions: BridgeToolExecuteContext = {
        toolCallId: `${paused.executionId}#ptc-${paused.callIndex}`,
        approved: true,
        ...(paused.approvalWorkdir !== undefined ? { approvalWorkdir: paused.approvalWorkdir } : {}),
        ...(paused.retryOf !== undefined ? { approvalRetryOf: paused.retryOf } : {}),
        ...(toolOptions.abortSignal ? { abortSignal: toolOptions.abortSignal } : {}),
      }
      let response: PtcBridgeResponse
      try {
        const result = await execute(paused.input, resumeOptions)
        response = { callId: paused.callId, ok: true, result: result ?? null }
      } catch (error: unknown) {
        if (error instanceof ToolPolicyError && !policyDenials.has(outerToolCallId)) {
          policyDenials.set(outerToolCallId, error.message)
        }
        response = {
          callId: paused.callId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      try {
        context.sendBridgeResume({ callId: paused.callId, response })
      } catch {
        return { error: 'The suspended execution is no longer active.' }
      }

      const outcome = await attachPromise
      if (outcome.status === 'paused') {
        // Keep the recorded progress across the next approval boundary too.
        pausedHere = true
        pausedExecutions.set(outerToolCallId, {
          executionId: paused.executionId,
          callId: outcome.paused.callId,
          callIndex: outcome.paused.callIndex,
          tool: outcome.paused.tool,
          input: parseInputJson(outcome.paused.inputJson),
          inputJson: outcome.paused.inputJson,
          ...(outcome.paused.workdir !== undefined ? { approvalWorkdir: outcome.paused.workdir } : {}),
          ...(outcome.paused.retryOf !== undefined ? { retryOf: outcome.paused.retryOf } : {}),
          ...(outcome.paused.justification !== undefined ? { justification: outcome.paused.justification } : {}),
        })
        throw toPauseError(outerToolCallId, outcome.paused)
      }
      return completedResult(outerToolCallId, outcome)
    } finally {
      unsubscribe()
      toolOptions.abortSignal?.removeEventListener('abort', cancelOnAbort)
      if (!pausedHere) {
        policyDenials.delete(outerToolCallId)
        clearPtcProgress(outerToolCallId)
      }
    }
  }

  return { tool, description }
}

/** Paused outcomes never reach here: the caller turns them into a pause error first. */
function toModelFacingResult(outcome: Exclude<PtcExecOutcome, { status: 'paused' }>): Record<string, unknown> {
  switch (outcome.status) {
    case 'completed':
      return {
        status: 'completed',
        result: outcome.result,
        resultTruncated: outcome.resultTruncated,
        consoleOutput: outcome.consoleOutput,
        consoleTruncated: outcome.consoleTruncated,
        usage: outcome.usage,
        ...(outcome.logPath ? { logPath: outcome.logPath } : {}),
      }
    case 'cancelled':
      return {
        cancelled: true,
        consoleOutput: outcome.consoleOutput,
        usage: outcome.usage,
        ...(outcome.logPath ? { logPath: outcome.logPath } : {}),
      }
    case 'error':
      return {
        error: outcome.error,
        consoleOutput: outcome.consoleOutput,
        usage: outcome.usage,
        ...(outcome.logPath ? { logPath: outcome.logPath } : {}),
      }
  }
}

function toPauseError(outerToolCallId: string, paused: PtcPausedInfo): Error {
  if (paused.name === 'CommandEscalationApprovalPausedError') {
    return new CommandEscalationApprovalPausedError(
      outerToolCallId,
      paused.command ?? '',
      paused.retryOf ?? '',
      paused.justification ?? '',
      paused.workdir ?? ''
    )
  }
  return new UserExecApprovalPausedError(
    outerToolCallId,
    paused.command ?? `${paused.tool} call inside run_program`,
    paused.explanation,
    undefined,
    paused.workdir
  )
}

function parseInputJson(inputJson: string): unknown {
  try {
    return JSON.parse(inputJson)
  } catch {
    return null
  }
}
