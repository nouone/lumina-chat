/**
 * Slice 7h pass 2: main-host read-only Judge toolset on the PTC bridge.
 *
 * One `run_program` tool whose inner calls execute through the main host
 * executor: read_file/search_files are boundary-confined in main, run_command
 * must pass the shared local-only Judge classifier, and every call is
 * deny-only (never pauses, never creates an approval request).
 */
import { randomUUID } from 'node:crypto'
import type { SafetyLists } from '@shared/safety-lists'
import { RUN_PROGRAM_INPUT_SCHEMA, ptcOutcomeModelResult } from '@shared/ptc/contract'
import { PTC_MAX_TIMEOUT_MS, PTC_TOOLS, type PtcBridgeRequest, type PtcExecOutcome } from '@shared/ptc/protocol'
import { buildJudgeRunProgramDescription, JUDGE_PTC_TOOL_NAME } from '@shared/executor-judge/judge-tools'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { executeJudgeHostTool } from './main-host-tool-executor'
import type { MainPtcHost, PtcInnerDispatchResult } from './ptc/main-ptc-host'

export interface MainJudgeToolsetOptions {
  sessionId?: string
  toolCallId?: string
  roots: string[]
  safety: SafetyLists
  host: MainPtcHost
  /** Tracks the live worker execution id so a cancel command can kill it. */
  onExecutionId?: (executionId: string | undefined) => void
}

export function buildMainJudgeToolset(options: MainJudgeToolsetOptions): ToolSet | undefined {
  const roots = options.roots.filter((root) => typeof root === 'string' && root.trim().length > 0)
  const description = buildJudgeRunProgramDescription({
    provided: { read_file: true, search_files: true, run_command: true },
    workspaceRoots: roots,
  })
  const dispatch = async (request: PtcBridgeRequest): Promise<PtcInnerDispatchResult> => {
    if (!(PTC_TOOLS as readonly string[]).includes(request.tool)) {
      return { status: 'denied', error: `${String(request.tool)} is not available inside run_program.` }
    }
    const args =
      request.input && typeof request.input === 'object' && !Array.isArray(request.input)
        ? (request.input as Record<string, unknown>)
        : {}
    try {
      const outcome = await executeJudgeHostTool(
        {
          sessionId: options.sessionId ?? 'judge-review',
          runId: 'judge-review',
          replyMessageId: '',
          toolCallId: request.callId,
          toolName: request.tool,
          args,
          workingDirectory: roots[0] ?? '',
          workingDirectories: roots,
          approvalMode: 'full_access',
        },
        { roots, safety: options.safety }
      )
      if (outcome.status === 'denied') return { status: 'denied', error: outcome.error }
      return { status: 'allowed', result: outcome.result ?? null }
    } catch (error) {
      return { status: 'denied', error: error instanceof Error ? error.message : String(error) }
    }
  }
  const tool: ToolSet[string] = {
    description,
    inputSchema: validatedToolSchema(RUN_PROGRAM_INPUT_SCHEMA),
    execute: async (rawInput, toolOptions) => {
      const input = rawInput as { code?: unknown; timeout?: unknown }
      const code = typeof input?.code === 'string' ? input.code : ''
      if (!code.trim()) throw new Error('code must be a non-empty string')
      const executionId = `judge-ptc-${options.toolCallId ?? toolOptions.toolCallId ?? randomUUID()}-${Date.now().toString(36)}`
      const timeout =
        typeof input.timeout === 'number' && input.timeout > 0
          ? Math.min(Math.floor(input.timeout), PTC_MAX_TIMEOUT_MS)
          : undefined
      const cancel = () => {
        options.host.cancel(executionId)
      }
      toolOptions.abortSignal?.addEventListener('abort', cancel, { once: true })
      options.onExecutionId?.(executionId)
      try {
        const result = await options.host.start(
          {
            executionId,
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            toolCallId: options.toolCallId ?? toolOptions.toolCallId ?? executionId,
            code,
            ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
          },
          dispatch
        )
        if (result.status === 'paused' || result.outcome.status === 'paused') {
          return { error: 'Approvals are unavailable in Judge mode; the call was not executed.' }
        }
        const outcome = result.status === 'outcome' ? result.outcome : result
        return ptcOutcomeModelResult(outcome as Exclude<PtcExecOutcome, { status: 'paused' }>)
      } finally {
        toolOptions.abortSignal?.removeEventListener('abort', cancel)
        options.onExecutionId?.(undefined)
      }
    },
  }
  return { [JUDGE_PTC_TOOL_NAME]: tool }
}
