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
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { CommandEscalationApprovalPausedError, UserExecApprovalPausedError } from '@/packages/user-exec-approval'
import { asRecord, stringField, toTextModelOutput } from './model-output'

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
): { name: string; command?: string; workdir?: string; retryOf?: string; justification?: string } | null {
  if (error instanceof UserExecApprovalPausedError) {
    return { name: error.name, command: error.command, workdir: error.workdir }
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
  const error = stringField(record, 'error')
  if (error && record.status !== 'completed') {
    const sections = [`Program error: ${error}`]
    const consoleOutput = stringField(record, 'consoleOutput')
    if (consoleOutput) sections.push(`Program output:\n${consoleOutput}`)
    const logPath = stringField(record, 'logPath')
    if (logPath) sections.push(`Execution log: ${logPath}`)
    return sections.join('\n\n')
  }
  const sections: string[] = []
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

export function buildProgrammaticToolCallingTool(context: ProgrammaticToolCallingContext): {
  tool: ToolSet[string]
  description: string
} {
  /** Suspended executions keyed by the outer tool-call id, so a resume lands on the same worker. */
  const pausedExecutions = new Map<string, PausedExecution>()

  const description = `
## Programmatic Tool Calling
Prefer \`run_program\` without being asked whenever the task involves any of:
- Multiple file searches or reads (two or more files, or many matches).
- Repository exploration or dependency tracing (find X, then read where it is used, then read those).
- Log analysis or bulk data processing across files.
- Repetitive or dependent tool operations (loops, search-then-read chains, batch checks).
- Work whose intermediate results are large and only the filtered or final answer matters.
Prefer the standalone tools for simple, isolated operations: a single lookup, one file read, one command. Do not wrap a trivial one-call task in run_program.
The program receives async \`read_file\`, \`search_files\` and \`run_command\` functions with the same arguments, path rules and approval policies as the standalone tools.
- Write an async JavaScript program and \`return\` one final value; that value and the program's console output are all you receive back.
- Intermediate tool results never enter the conversation. Print progress sparingly with console.log; it is kept with the final result and in the execution log.
- Each tool call is subject to the session approval policy. A call that needs user approval pauses the whole program; after the answer the program continues from that exact point, and completed calls are not repeated.
- Limits: ${PTC_MAX_TIMEOUT_MS / 1000}s maximum runtime, bounded tool-call count and output sizes.
`

  const tool: ToolSet[string] = {
    description:
      'Run a JavaScript program with read_file, search_files and run_command as async functions. ' +
      'Prefer it for multi-file searches or reads, repository exploration and dependency tracing, log or bulk data processing, ' +
      'repetitive or dependent tool operations, and tasks where only a filtered final answer matters, so intermediate results stay out of the conversation. ' +
      'Use the standalone tools for simple, isolated operations. ' +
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
        void routeBridgeRequest(request)
      })

      async function routeBridgeRequest(request: PtcBridgeRequest): Promise<void> {
        const respond = (response: PtcBridgeResponse) => {
          try {
            context.sendBridgeResponse({ callId: request.callId, response })
          } catch {
            // The execution is gone; the worker's watchdog reports it.
          }
        }
        const target = context.tools[request.tool]
        if (!target?.execute) {
          respond({ callId: request.callId, ok: false, error: `tool ${request.tool} is not available` })
          return
        }
        const toolOptionsForCall: BridgeToolExecuteContext = {
          toolCallId: `${executionId}#ptc-${request.callIndex}`,
          ...(toolOptions.abortSignal ? { abortSignal: toolOptions.abortSignal } : {}),
        }
        try {
          const execute = target.execute as (
            callInput: unknown,
            callOptions: BridgeToolExecuteContext
          ) => Promise<unknown>
          const result = await execute(request.input, toolOptionsForCall)
          respond({ callId: request.callId, ok: true, result: result ?? null })
        } catch (error: unknown) {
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

      try {
        const outcome = await context.exec(params)
        if (outcome.status === 'paused') {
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
        return toModelFacingResult(outcome)
      } finally {
        unsubscribe()
        toolOptions.abortSignal?.removeEventListener('abort', cancelExecution)
      }
    },
    toModelOutput: toTextModelOutput(formatProgrammaticOutput),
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
      return toModelFacingResult(outcome)
    } finally {
      toolOptions.abortSignal?.removeEventListener('abort', cancelOnAbort)
    }
  }

  return { tool, description }
}

function toModelFacingResult(outcome: PtcExecOutcome): Record<string, unknown> {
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
    default:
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
    undefined,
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
