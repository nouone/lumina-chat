/**
 * Shared line filter for raw command output.
 *
 * The filter must run where the complete output exists (the main process, before the inline
 * preview is capped), so the tool layer and the executors share one implementation.
 */

export const MAX_COMMAND_OUTPUT_FILTER_PATTERNS = 20
export const MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH = 200
export const MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES = 5

export interface CommandOutputFilter {
  patterns: string[]
  contextLines: number
  ignoreCase: boolean
}

export interface CommandOutputFilterSummary extends CommandOutputFilter {
  matchedLines: number
  keptLines: number
  totalLines: number
}

/** Model-facing shape; accepted tolerantly because it crosses the IPC boundary. */
export type RawCommandOutputFilter = {
  patterns?: unknown
  context_lines?: unknown
  contextLines?: unknown
  ignore_case?: unknown
  ignoreCase?: unknown
}

export function normalizeCommandOutputFilter(
  filter: RawCommandOutputFilter | undefined
): CommandOutputFilter | undefined {
  if (filter === undefined) return undefined
  const patterns = filter.patterns
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new Error('output_filter.patterns must be a non-empty array of literal substrings')
  }
  if (patterns.length > MAX_COMMAND_OUTPUT_FILTER_PATTERNS) {
    throw new Error(`output_filter.patterns must not contain more than ${MAX_COMMAND_OUTPUT_FILTER_PATTERNS} patterns`)
  }
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || !pattern) {
      throw new Error(
        'output_filter.patterns must be non-empty literal substrings; regular expressions are not supported'
      )
    }
    if (pattern.length > MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH) {
      throw new Error(`output_filter patterns must not exceed ${MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH} characters`)
    }
  }
  const contextValue = filter.contextLines ?? filter.context_lines ?? 0
  if (!Number.isInteger(contextValue) || contextValue < 0 || contextValue > MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES) {
    throw new Error(
      `output_filter.context_lines must be an integer from 0 to ${MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES}`
    )
  }
  return {
    patterns,
    contextLines: contextValue,
    ignoreCase: filter.ignoreCase === true || filter.ignore_case === true,
  }
}

export interface FilteredOutputStream {
  text: string
  matchedLines: number
  keptLines: number
  totalLines: number
}

/** Keeps matching lines verbatim plus optional context; one marker line per omitted interior range. */
export function filterCommandOutputStream(text: string, filter: CommandOutputFilter): FilteredOutputStream {
  const lines = text === '' ? [] : text.split('\n')
  const patterns = filter.ignoreCase ? filter.patterns.map((pattern) => pattern.toLowerCase()) : filter.patterns
  const keep: boolean[] = new Array(lines.length).fill(false)
  let matchedLines = 0
  for (const [index, line] of lines.entries()) {
    const haystack = filter.ignoreCase ? line.toLowerCase() : line
    if (!patterns.some((pattern) => haystack.includes(pattern))) continue
    matchedLines++
    const from = Math.max(0, index - filter.contextLines)
    const to = Math.min(lines.length - 1, index + filter.contextLines)
    for (let at = from; at <= to; at++) keep[at] = true
  }
  if (matchedLines === 0) return { text: '', matchedLines: 0, keptLines: 0, totalLines: lines.length }
  const parts: string[] = []
  let keptLines = 0
  let skipped = 0
  for (const [index, line] of lines.entries()) {
    if (!keep[index]) {
      skipped++
      continue
    }
    if (skipped > 0) {
      // A gap before the first kept line needs no marker; the omission is already visible.
      if (parts.length > 0) parts.push(`[... ${skipped} line${skipped === 1 ? '' : 's'} skipped ...]`)
      skipped = 0
    }
    parts.push(line)
    keptLines++
  }
  return { text: parts.join('\n'), matchedLines, keptLines, totalLines: lines.length }
}

export interface FilteredCommandOutput {
  stdout: string
  stderr: string
  summary: CommandOutputFilterSummary
}

/** Applies one filter to both streams and reports counts over the complete raw output. */
export function applyCommandOutputFilter(
  stdout: string,
  stderr: string,
  filter: CommandOutputFilter
): FilteredCommandOutput {
  const filteredStdout = filterCommandOutputStream(stdout, filter)
  const filteredStderr = filterCommandOutputStream(stderr, filter)
  return {
    stdout: filteredStdout.text,
    stderr: filteredStderr.text,
    summary: {
      patterns: filter.patterns,
      contextLines: filter.contextLines,
      ignoreCase: filter.ignoreCase,
      matchedLines: filteredStdout.matchedLines + filteredStderr.matchedLines,
      keptLines: filteredStdout.keptLines + filteredStderr.keptLines,
      totalLines: filteredStdout.totalLines + filteredStderr.totalLines,
    },
  }
}
