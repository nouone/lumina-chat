import {
  applyCommandOutputFilter,
  readCommandOutputFilterSummary,
  type CommandOutputFilter,
  type CommandOutputFilterSummary,
} from '../command-output-filter'
import { SANDBOX_EXEC_INLINE_OUTPUT_LIMIT, type SandboxExecResult } from '../sandbox-provider'

/** The shape both hosts hand back for a `code_execution` call; identical field-for-field. */
export interface CodeExecutionToolResult {
  stdout: string
  stderr: string
  exitCode: number
  errorCode?: string
  cancelled?: boolean
  outputFile?: string
  outputFilter?: CommandOutputFilterSummary
}

/** Keep the head and tail of an over-long stream, marking what was dropped. */
export function truncateToolOutput(output: string, maxLength = SANDBOX_EXEC_INLINE_OUTPUT_LIMIT): string {
  if (output.length <= maxLength) return output
  const half = Math.floor(maxLength / 2)
  return `${output.slice(0, half)}\n\n... [truncated ${output.length - maxLength} characters] ...\n\n${output.slice(-half)}`
}

/**
 * Post-process one sandbox exec into the code_execution tool result. The executor filters the
 * complete raw streams and reports the summary when it understands the parameter; an executor
 * that ignored it leaves the job here, on the text it did return, so the counts always describe
 * the output the filter actually saw. The capture is only useful once something was cut.
 */
export function buildCodeExecutionResult(
  result: SandboxExecResult,
  requestedFilter: CommandOutputFilter | undefined,
  options: { cancelled?: boolean } = {}
): CodeExecutionToolResult {
  const cancelled = options.cancelled === true
  const appliedFilter = readCommandOutputFilterSummary(result.outputFilter)
  const localFilter =
    appliedFilter === undefined && requestedFilter
      ? applyCommandOutputFilter(result.stdout, result.stderr, requestedFilter)
      : undefined
  const inlineStdout = appliedFilter ? result.stdout : (localFilter?.stdout ?? result.stdout)
  const inlineStderr = appliedFilter ? result.stderr : (localFilter?.stderr ?? result.stderr)
  const filterSummary = appliedFilter ?? localFilter?.summary
  const stdout = truncateToolOutput(inlineStdout)
  const stderr = truncateToolOutput(inlineStderr)
  const filterDroppedLines = filterSummary !== undefined && filterSummary.keptLines < filterSummary.totalLines
  const outputWasShortened =
    result.outputTruncated === true || stdout !== inlineStdout || stderr !== inlineStderr || filterDroppedLines
  return {
    stdout,
    stderr,
    exitCode: cancelled ? 130 : result.exitCode,
    errorCode: result.errorCode,
    ...(cancelled ? { cancelled: true } : {}),
    ...(result.outputFile && outputWasShortened ? { outputFile: result.outputFile } : {}),
    ...(filterSummary ? { outputFilter: filterSummary } : {}),
  }
}
