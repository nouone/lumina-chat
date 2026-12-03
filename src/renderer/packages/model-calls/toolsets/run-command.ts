import {
  applyCommandOutputFilter,
  type CommandOutputFilter,
  type CommandOutputFilterSummary,
  MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES,
  MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH,
  MAX_COMMAND_OUTPUT_FILTER_PATTERNS,
  normalizeCommandOutputFilter,
  type RawCommandOutputFilter,
} from '@shared/command-output-filter'
import type { SandboxProvider } from '@shared/sandbox-provider'
import type { CommandApprovalMode, RunCommandShell } from '@shared/types/command-execution'
import type { UserExecApprovalSource } from '@shared/types/user-exec'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { trackAgentModeFullAccessBypass } from '@/analytics/agent-mode'
import { skillsController } from '@/packages/skills/controller'
import { CommandEscalationApprovalPausedError, UserExecApprovalPausedError } from '@/packages/user-exec-approval'
import platform from '@/platform'
import { asRecord, numberField, stringField, toTextModelOutput } from './model-output'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 120_000
const MAX_INLINE_OUTPUT_LENGTH = 12_000
const MAX_JUSTIFICATION_LENGTH = 1_000

interface RunCommandContext {
  sessionId: string
  platform: string
  provider?: SandboxProvider
  ensureSandbox?: () => Promise<{ success: boolean; error?: string }>
  workingDirectories: string[]
  approvalMode: CommandApprovalMode
  requestSmartApproval: (
    toolCallId: string,
    command: string,
    signal?: AbortSignal,
    workdir?: string
  ) => Promise<UserExecApprovalSource>
  onUsed?: () => void
}

interface RunCommandInput {
  command: string
  workdir?: string
  shell?: RunCommandShell
  timeout?: number
  output_filter?: RawCommandOutputFilter
  sandbox_permissions?: 'danger-full-access'
  justification?: string
}

interface RunCommandResult {
  success: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  cwd: string
  sandboxed: boolean
  sandboxDenied?: boolean
  retryAvailable?: boolean
  cancelled?: boolean
  outputFile?: string
  outputFilter?: CommandOutputFilterSummary
  escalationIgnored?: 'full_access' | 'no_matching_failure'
}

function formatRunCommandOutput(output: unknown): string {
  const record = asRecord(output)
  const stdout = stringField(record, 'stdout') ?? ''
  const stderr = stringField(record, 'stderr') ?? ''
  const cwd = stringField(record, 'cwd')
  const retryAvailable = record?.retryAvailable === true
  const outputFile = stringField(record, 'outputFile')
  const exitCode = numberField(record, 'exitCode')
  const sandboxDenied = record?.sandboxDenied === true
  const escalationIgnoredReason = stringField(record, 'escalationIgnored')
  const sections = [`Exit code: ${exitCode ?? 'unknown'}`]
  if (cwd) sections.push(`Working directory: ${cwd}`)
  const filter = asRecord(record?.outputFilter)
  if (filter) sections.push(formatOutputFilterNotice(filter, outputFile !== undefined))
  if (stdout) sections.push(`Stdout:\n${stdout}`)
  if (stderr) sections.push(`Stderr:\n${stderr}`)
  if (!stdout && !stderr) sections.push('(no output)')
  if (outputFile) sections.push(`Output capture: ${outputFile}`)
  if (sandboxDenied) {
    sections.push('Sandbox signal: the command may have been blocked by the file sandbox.')
  }
  if (escalationIgnoredReason === 'full_access') {
    sections.push(
      'Host retry fields were ignored: this session has Full Access, so the command ran directly on the host and no sandbox failure was available to escalate.'
    )
  } else if (escalationIgnoredReason === 'no_matching_failure') {
    sections.push(
      'Host retry fields were ignored because no matching sandbox failure was available. This call followed the normal sandbox-first or approval path.'
    )
  }
  if (retryAvailable) {
    sections.push(
      'The command failed in the sandbox. If host access is genuinely required, retry this exact command, workdir, and shell once with sandbox_permissions="danger-full-access" and a one-sentence justification. The harness binds the matching one-time failure internally; do not invent or pass a retry reference. Do not escalate ordinary command errors.'
    )
  }
  return sections.join('\n\n')
}

function formatOutputFilterNotice(filter: Record<string, unknown>, hasOutputCapture: boolean): string {
  const patterns = Array.isArray(filter.patterns)
    ? filter.patterns.filter((pattern): pattern is string => typeof pattern === 'string')
    : []
  const contextLines = numberField(filter, 'contextLines') ?? 0
  const matchedLines = numberField(filter, 'matchedLines') ?? 0
  const keptLines = numberField(filter, 'keptLines') ?? 0
  const totalLines = numberField(filter, 'totalLines') ?? 0
  const lineCount = (count: number) => `${count} output line${count === 1 ? '' : 's'}`
  const options = [
    patterns.length ? `patterns: ${patterns.map((pattern) => `"${pattern}"`).join(', ')}` : 'patterns: (none)',
    contextLines > 0 ? `${contextLines} context line${contextLines === 1 ? '' : 's'}` : 'no context lines',
    filter.ignoreCase === true ? 'case-insensitive' : 'case-sensitive',
  ].join('; ')
  if (matchedLines === 0) {
    return (
      `Output filter applied (${options}): none of the ${lineCount(totalLines)} matched, so stdout and stderr are ` +
      'empty here. The exit code is unchanged.' +
      (hasOutputCapture
        ? ' The full output capture is unfiltered.'
        : ' Re-run without output_filter, or broaden the patterns, if this is unexpected.')
    )
  }
  return (
    `Output filter applied (${options}): showing ${keptLines} of ${totalLines} lines; ${matchedLines} matched. ` +
    'Kept lines are verbatim and [... N lines skipped ...] marks omitted ranges. ' +
    'The exit code is unchanged.' +
    (hasOutputCapture ? ' The full output capture is unfiltered.' : '')
  )
}

/**
 * Host calls are filtered in the main process, where the complete raw output still exists, and
 * report the summary back. Executors that ignore the parameter fall back to filtering the text
 * they did return, so the counts always describe the output the filter actually saw.
 */
function prepareCommandOutput(
  stdout: string,
  stderr: string,
  outputFile: string | undefined,
  filter: CommandOutputFilter | undefined,
  applied?: CommandOutputFilterSummary
): { stdout: string; stderr: string; outputFile?: string; outputFilter?: CommandOutputFilterSummary } {
  if (applied) return { ...compactCommandOutput(stdout, stderr, outputFile), outputFilter: applied }
  if (!filter) return compactCommandOutput(stdout, stderr, outputFile)
  const filtered = applyCommandOutputFilter(stdout, stderr, filter)
  return { ...compactCommandOutput(filtered.stdout, filtered.stderr, outputFile), outputFilter: filtered.summary }
}

function normalizedTimeout(timeout: number | undefined): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('timeout must be a positive number')
  return Math.min(Math.floor(timeout), MAX_TIMEOUT_MS)
}

function truncateToBudget(output: string, budget: number): string {
  if (output.length <= budget) return output
  const marker = '\n... [truncated; see full output file when available] ...\n'
  if (budget <= marker.length) return marker.slice(0, budget)
  const contentBudget = budget - marker.length
  const head = Math.ceil(contentBudget / 2)
  const tail = Math.floor(contentBudget / 2)
  return `${output.slice(0, head)}${marker}${output.slice(-tail)}`
}

function compactCommandOutput(
  stdout: string,
  stderr: string,
  existingOutputFile?: string
): { stdout: string; stderr: string; outputFile?: string } {
  if (stdout.length + stderr.length <= MAX_INLINE_OUTPUT_LENGTH) {
    return { stdout, stderr, ...(existingOutputFile ? { outputFile: existingOutputFile } : {}) }
  }

  const stdoutBudget = stderr ? Math.floor(MAX_INLINE_OUTPUT_LENGTH / 2) : MAX_INLINE_OUTPUT_LENGTH
  const stderrBudget = stdout ? MAX_INLINE_OUTPUT_LENGTH - stdoutBudget : MAX_INLINE_OUTPUT_LENGTH
  return {
    stdout: truncateToBudget(stdout, stdoutBudget),
    stderr: truncateToBudget(stderr, stderrBudget),
    ...(existingOutputFile ? { outputFile: existingOutputFile } : {}),
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
}

export function buildRunCommandTool(context: RunCommandContext): { tool: ToolSet[string]; description: string } {
  const isWindows = context.platform === 'win32'
  const shell: RunCommandShell = isWindows ? 'powershell' : 'bash'
  const sandboxProvider = context.provider
  const sandboxRunCommand = sandboxProvider?.runCommand?.bind(sandboxProvider)
  const ensureSandbox = context.ensureSandbox
  const sandboxAvailable = !isWindows && sandboxRunCommand !== undefined && ensureSandbox !== undefined
  const fullAccess = context.approvalMode === 'full_access'
  const hostRetryAvailable = sandboxAvailable && !fullAccess
  const executionCache = new Map<string, { signature: string; promise: Promise<RunCommandResult> }>()

  const executionGuidance = fullAccess
    ? '- Full Access is enabled: commands run directly on the host without an approval step.'
    : !sandboxAvailable
      ? '- No OS command sandbox is available in this session; commands run on the host following the session approval policy.'
      : `- Commands run in the file sandbox first; user-granted workdirs remain writable inside the sandbox.
- Request full host access only after a real failed sandbox call, by repeating the exact command/workdir/shell with \`sandbox_permissions\` and \`justification\`. A sandbox-denied marker is one signal, not the only one.`

  const description = `
## Command Execution
Use \`run_command\` for project commands, shell commands, commands required by loaded skills, and Node.js scripts. The shell is ${shell}${isWindows ? '; use PowerShell syntax (Bash is unavailable). Windows paths shown with forward slashes, such as C:/Users/name, are valid in PowerShell' : ''}.
- Commands start in the selected workdir; do not prepend ${isWindows ? 'cd or Set-Location' : 'cd'}.
${executionGuidance}
- Do not append \`| head\` or \`| tail\` merely to limit output; output is already bounded.
- Use \`output_filter\` for noisy commands: \`patterns\` are literal substrings, \`context_lines\` keeps surrounding lines verbatim, and filtering happens before truncation. Omit it when the full output matters.
- For reusable Node.js work, write the code to a file, then run it with \`node path/to/script.mjs\`.
`

  const tool: ToolSet[string] = {
    description:
      `Run a ${shell} command in the current project. ` +
      (fullAccess
        ? 'This session has Full Access, so commands run directly on the host without an approval step.'
        : sandboxAvailable
          ? 'Commands run in the sandbox first; an exact failed call can request a one-time host retry.'
          : 'No OS command sandbox is available in this session, so host execution follows the session approval policy.') +
      ' Optional output_filter keeps only the lines matching literal patterns, with surrounding context, before inline truncation.',
    inputSchema: validatedToolSchema({
      type: 'object',
      properties: {
        command: { type: 'string', description: `The ${shell} command to execute.` },
        workdir: {
          type: 'string',
          description:
            'Command working directory. Defaults to the first user-granted workdir, then the sandbox directory.',
        },
        shell: { type: 'string', enum: [shell], description: `Must be ${shell} on this platform.` },
        timeout: { type: 'number', description: `Timeout in milliseconds, capped at ${MAX_TIMEOUT_MS}.` },
        output_filter: {
          type: 'object',
          description:
            'Optional line filter applied to raw stdout and stderr before truncation. Use it for noisy build or test logs; the exit code and the full output capture stay unfiltered.',
          properties: {
            patterns: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_COMMAND_OUTPUT_FILTER_PATTERNS,
              description: 'Literal substrings, not regular expressions. A line is kept when it contains any pattern.',
              items: { type: 'string', minLength: 1, maxLength: MAX_COMMAND_OUTPUT_FILTER_PATTERN_LENGTH },
            },
            context_lines: {
              type: 'integer',
              minimum: 0,
              maximum: MAX_COMMAND_OUTPUT_FILTER_CONTEXT_LINES,
              description: 'Verbatim lines kept before and after each match, like grep -C. Defaults to 0.',
            },
            ignore_case: {
              type: 'boolean',
              description: 'Match patterns case-insensitively. Defaults to false.',
            },
          },
          required: ['patterns'],
          additionalProperties: false,
        },
        ...(hostRetryAvailable
          ? {
              sandbox_permissions: {
                type: 'string' as const,
                enum: ['danger-full-access'],
                description:
                  'Request a one-time host retry of an exact failed sandbox command. Valid only with justification.',
              },
              justification: {
                type: 'string' as const,
                maxLength: MAX_JUSTIFICATION_LENGTH,
                description: 'One sentence explaining why this exact failed command needs host access.',
              },
            }
          : {}),
      },
      required: ['command'],
      additionalProperties: false,
    }),
    execute: (rawInput, toolOptions) => {
      const input = rawInput as RunCommandInput
      if (!input.command.trim()) return Promise.reject(new Error('command must not be empty'))
      if (input.workdir !== undefined && !input.workdir.trim()) {
        return Promise.reject(new Error('workdir must not be empty'))
      }
      if (input.shell !== undefined && input.shell !== shell) {
        return Promise.reject(new Error(`run_command uses ${shell} on this platform`))
      }
      let outputFilter: CommandOutputFilter | undefined
      try {
        outputFilter = normalizeCommandOutputFilter(input.output_filter)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      const escalationFields = [input.sandbox_permissions, input.justification]
      const escalationRequested = escalationFields.some((value) => value !== undefined)
      if (escalationRequested) {
        const justification = input.justification
        if (input.sandbox_permissions === undefined || justification === undefined) {
          return Promise.reject(
            new Error('sandbox_permissions and justification must be provided together for a host retry')
          )
        }
        if (!justification.trim()) {
          return Promise.reject(new Error('justification must be a non-empty sentence'))
        }
        if (justification.length > MAX_JUSTIFICATION_LENGTH) {
          return Promise.reject(new Error(`justification must not exceed ${MAX_JUSTIFICATION_LENGTH} characters`))
        }
      }

      const signature = JSON.stringify(input)
      const existing = executionCache.get(toolOptions.toolCallId)
      if (existing) {
        if (existing.signature !== signature) {
          return Promise.reject(new Error(`Tool call ${toolOptions.toolCallId} was reused with different arguments`))
        }
        return existing.promise
      }

      let hostExecutionStarted = false
      const execution = Promise.resolve().then(async (): Promise<RunCommandResult> => {
        const timeout = normalizedTimeout(input.timeout)
        const approvalContext = toolOptions as typeof toolOptions & {
          approved?: boolean
          approvalWorkdir?: string
          approvalRetryOf?: string
        }
        const alreadyApproved = approvalContext.approved === true

        let sandboxReady = false
        let sandboxWorkingDirectory: string | undefined
        if (sandboxRunCommand && ensureSandbox) {
          try {
            sandboxReady = (await ensureSandbox()).success
          } catch {
            // A runtime startup failure is recoverable through the normal host approval path below.
          }
          throwIfAborted(toolOptions.abortSignal)
          if (sandboxReady) {
            const status = await sandboxProvider?.getStatus().catch(() => undefined)
            sandboxWorkingDirectory = status?.workingDirectory ?? undefined
          }
        }

        const baseCwd = context.workingDirectories[0] ?? sandboxWorkingDirectory
        const cwd = await skillsController.resolveUserExecCwd({ cwd: input.workdir, baseCwd })
        let retryOf: string | undefined
        let retryResolutionError: string | undefined
        if (escalationRequested && !fullAccess) {
          const retry = await skillsController.resolveCommandRetry({
            sessionId: context.sessionId,
            ...(alreadyApproved && approvalContext.approvalRetryOf ? { retryOf: approvalContext.approvalRetryOf } : {}),
            command: input.command,
            cwd,
            shell,
          })
          if (retry.valid) retryOf = retry.retryOf
          else retryResolutionError = retry.error
        }
        const groundedEscalation = retryOf !== undefined
        let escalationIgnoredReason: RunCommandResult['escalationIgnored']
        if (escalationRequested && !groundedEscalation) {
          escalationIgnoredReason = fullAccess ? 'full_access' : 'no_matching_failure'
        }

        if (!isWindows && sandboxRunCommand && sandboxReady && !fullAccess && !groundedEscalation) {
          const cwd = input.workdir ?? sandboxProvider?.getAcceptedExtraWritableDirs?.()[0] ?? sandboxWorkingDirectory
          if (!cwd) throw new Error('No sandbox working directory is available')
          const cancel = () => {
            void platform.sandboxKill?.({ sessionId: context.sessionId, toolCallId: toolOptions.toolCallId })
          }
          toolOptions.abortSignal?.addEventListener('abort', cancel, { once: true })
          try {
            const result = await sandboxRunCommand({
              command: input.command,
              shell,
              workdir: cwd,
              timeout,
              toolCallId: toolOptions.toolCallId,
            })
            const executedCwd = result.cwd ?? cwd
            const output = prepareCommandOutput(result.stdout, result.stderr, result.outputFile, outputFilter)
            context.onUsed?.()
            return {
              success: result.exitCode === 0,
              exitCode: result.exitCode,
              stdout: output.stdout,
              stderr: output.stderr,
              cwd: executedCwd,
              sandboxed: true,
              ...(output.outputFile ? { outputFile: output.outputFile } : {}),
              ...(output.outputFilter ? { outputFilter: output.outputFilter } : {}),
              ...(result.sandbox?.denied ? { sandboxDenied: true } : {}),
              ...(result.retryOf ? { retryAvailable: true } : {}),
              ...(escalationIgnoredReason ? { escalationIgnored: escalationIgnoredReason } : {}),
            }
          } finally {
            toolOptions.abortSignal?.removeEventListener('abort', cancel)
          }
        }

        const approvalMatchesCwd = alreadyApproved && approvalContext.approvalWorkdir === cwd
        if (alreadyApproved && approvalContext.approvalRetryOf && !groundedEscalation) {
          throw new Error(retryResolutionError ?? 'The approved sandbox failure is no longer available.')
        }
        // Reads as `groundedEscalation`, but narrows the mutable `retryOf` binding too.
        if (retryOf !== undefined) {
          const justification = input.justification
          if (!justification || input.sandbox_permissions !== 'danger-full-access') {
            throw new Error('Invalid host retry request')
          }
          if (!cwd) throw new Error('A workdir is required to retry a sandboxed command with host access')
          if (!approvalMatchesCwd && !fullAccess) {
            throw new CommandEscalationApprovalPausedError(
              toolOptions.toolCallId,
              input.command,
              retryOf,
              justification,
              cwd
            )
          }
        }

        let approvalSource: UserExecApprovalSource
        if (approvalMatchesCwd) approvalSource = 'user'
        else if (fullAccess) approvalSource = 'full_access'
        else if (context.approvalMode === 'always_ask') {
          throw new UserExecApprovalPausedError(toolOptions.toolCallId, input.command, undefined, undefined, cwd)
        } else {
          approvalSource = await context.requestSmartApproval(
            toolOptions.toolCallId,
            input.command,
            toolOptions.abortSignal,
            cwd
          )
        }

        if (!alreadyApproved && fullAccess) {
          trackAgentModeFullAccessBypass({ tool: 'run_command' })
        }
        throwIfAborted(toolOptions.abortSignal)
        hostExecutionStarted = true
        const cancel = () => {
          void skillsController.cancelUserExec({ sessionId: context.sessionId, toolCallId: toolOptions.toolCallId })
        }
        toolOptions.abortSignal?.addEventListener('abort', cancel, { once: true })
        try {
          const result = await skillsController.userExec(input.command, {
            ...(cwd ? { cwd } : {}),
            timeout,
            sessionId: context.sessionId,
            toolCallId: toolOptions.toolCallId,
            approvalSource,
            ...(outputFilter ? { outputFilter } : {}),
            ...(retryOf ? { retryOf, shell } : {}),
            ...(baseCwd ? { baseCwd } : {}),
            injectBundledNode: true,
          })
          const output = prepareCommandOutput(
            result.stdout,
            result.stderr,
            result.outputFile,
            outputFilter,
            result.outputFilter
          )
          context.onUsed?.()
          return {
            success: result.success,
            exitCode: result.exitCode,
            stdout: output.stdout,
            stderr: output.stderr,
            cwd: result.cwd ?? cwd ?? '(user home)',
            sandboxed: false,
            ...(output.outputFile ? { outputFile: output.outputFile } : {}),
            ...(output.outputFilter ? { outputFilter: output.outputFilter } : {}),
            ...(result.cancelled ? { cancelled: true } : {}),
            ...(escalationIgnoredReason ? { escalationIgnored: escalationIgnoredReason } : {}),
          }
        } finally {
          toolOptions.abortSignal?.removeEventListener('abort', cancel)
        }
      })

      executionCache.set(toolOptions.toolCallId, { signature, promise: execution })
      void execution.catch(() => {
        if (!hostExecutionStarted && executionCache.get(toolOptions.toolCallId)?.promise === execution) {
          executionCache.delete(toolOptions.toolCallId)
        }
      })
      return execution
    },
    toModelOutput: toTextModelOutput(formatRunCommandOutput),
  }

  return { tool, description }
}
