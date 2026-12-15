/**
 * Host-safe `run_program` contract (Slice 7g pass 4): the schema, tool
 * description and model-facing outcome shape shared by the renderer toolset
 * and the main-host tool definitions, so both describe the same tool.
 */
import type { JSONSchema7 } from '@ai-sdk/provider'
import { PTC_MAX_TIMEOUT_MS, type PtcExecOutcome } from './protocol'

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export const RUN_PROGRAM_TOOL_DESCRIPTION =
  'Run a JavaScript program with read_file, search_files and run_command as async functions. ' +
  'Use it for any multi-step work: multi-step investigation, repository verification (build/test/lint, git checks), ' +
  'batch or repetitive operations, multi-file searches or reads, and log or bulk data processing. ' +
  'If the work needs three or more tool operations, write ONE program instead of a chain of single-tool calls; ' +
  'only the final result enters the conversation. ' +
  'Keep the standalone tools for simple, isolated operations: one lookup, one file read, one command. ' +
  'Every call inside the program goes through the normal tool permissions and approval flow.'

/** Long guidance returned beside the toolset registration (renderer instructions). */
export const RUN_PROGRAM_GUIDE_DESCRIPTION = `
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

export const RUN_PROGRAM_INPUT_SCHEMA: ToolJsonSchema = {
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
}

/** Model-facing result of a terminal run_program outcome (never the paused variant). */
export function ptcOutcomeModelResult(outcome: Exclude<PtcExecOutcome, { status: 'paused' }>): Record<string, unknown> {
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
