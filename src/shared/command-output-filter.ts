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
  // Number.isInteger is not a type guard, so the typeof check is what narrows contextValue for the
  // comparisons below; a non-number still fails validation exactly as before.
  if (
    typeof contextValue !== 'number' ||
    !Number.isInteger(contextValue) ||
    contextValue < 0 ||
    contextValue > MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES
  ) {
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

/**
 * Model-facing `output_filter` property, shared by every execution tool so the accepted shape and
 * the wording stay identical wherever the filter is offered.
 */
export function commandOutputFilterSchema() {
  return {
    type: 'object' as const,
    description:
      'Optional line filter applied to raw stdout and stderr before truncation. Use it for noisy build or test logs; the exit code and the full output capture stay unfiltered.',
    properties: {
      patterns: {
        type: 'array' as const,
        minItems: 1,
        maxItems: MAX_COMMAND_OUTPUT_FILTER_PATTERNS,
        description: 'Literal substrings, not regular expressions. A line is kept when it contains any pattern.',
        items: { type: 'string' as const, minLength: 1, maxLength: MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH },
      },
      context_lines: {
        type: 'integer' as const,
        minimum: 0,
        maximum: MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES,
        description: 'Verbatim lines kept before and after each match, like grep -C. Defaults to 0.',
      },
      ignore_case: {
        type: 'boolean' as const,
        description: 'Match patterns case-insensitively. Defaults to false.',
      },
    },
    required: ['patterns'] as string[],
    additionalProperties: false as const,
  }
}

/**
 * Reads a summary back after it crossed a process boundary. Counts are treated as optional because
 * the summary arrives as untyped structured-clone data, and a missing count means zero kept lines.
 */
export function readCommandOutputFilterSummary(value: unknown): CommandOutputFilterSummary | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const count = (key: string) => {
    const raw = record[key]
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0
  }
  return {
    patterns: Array.isArray(record.patterns)
      ? record.patterns.filter((pattern): pattern is string => typeof pattern === 'string')
      : [],
    contextLines: count('contextLines'),
    ignoreCase: record.ignoreCase === true,
    matchedLines: count('matchedLines'),
    keptLines: count('keptLines'),
    totalLines: count('totalLines'),
  }
}

/** Tells the model what a filter did instead of leaving an unexplained gap in the output. */
export function formatCommandOutputFilterNotice(
  summary: CommandOutputFilterSummary,
  hasOutputCapture: boolean
): string {
  const lineCount = (count: number) => `${count} output line${count === 1 ? '' : 's'}`
  const options = [
    summary.patterns.length
      ? `patterns: ${summary.patterns.map((pattern) => `"${pattern}"`).join(', ')}`
      : 'patterns: (none)',
    summary.contextLines > 0
      ? `${summary.contextLines} context line${summary.contextLines === 1 ? '' : 's'}`
      : 'no context lines',
    summary.ignoreCase ? 'case-insensitive' : 'case-sensitive',
  ].join('; ')
  if (summary.matchedLines === 0) {
    return (
      `Output filter applied (${options}): none of the ${lineCount(summary.totalLines)} matched, so stdout and stderr are ` +
      'empty here. The exit code is unchanged.' +
      (hasOutputCapture
        ? ' The full output capture is unfiltered.'
        : ' Re-run without output_filter, or broaden the patterns, if this is unexpected.')
    )
  }
  return (
    `Output filter applied (${options}): showing ${summary.keptLines} of ${summary.totalLines} lines; ${summary.matchedLines} matched. ` +
    'Kept lines are verbatim and [... N lines skipped ...] marks omitted ranges. ' +
    'The exit code is unchanged.' +
    (hasOutputCapture ? ' The full output capture is unfiltered.' : '')
  )
}
