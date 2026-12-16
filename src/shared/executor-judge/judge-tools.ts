/**
 * Host-safe Judge read-only toolset contract and proxy (Slice 7h pass 1).
 *
 * The Judge inspects the repository through one `run_program` tool whose
 * in-program calls are read-only: read_file/search_files pass through, and
 * run_command must be proven allowed by the Judge command classifier. Any
 * approval-requiring path is a denial string returned into the program, never
 * a pause. Shared by the renderer Judge toolset and the main-host Judge
 * dispatch so both enforce the same contract text.
 */
import { PTC_TOOLS, type PtcToolName } from '@shared/ptc/protocol'
import { RUN_PROGRAM_GUIDE_DESCRIPTION } from '@shared/ptc/contract'
import type { ToolSet } from 'ai'

export const JUDGE_PTC_TOOL_NAME = 'run_program'

export interface JudgeRunCommandPolicyDecision {
  allowed: boolean
  /** Reason surfaced to the Judge program when the command is denied. */
  reason?: string
}

export interface JudgeToolsetOptions {
  /** The already-built standalone tools whose execute() the read-only proxy wraps. */
  tools: Partial<Record<'read_file' | 'search_files' | 'run_command', ToolSet[string]>>
  /** Classifies whether one run_command invocation is read-only. */
  classifyRunCommand?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
  /** The session's granted workspace roots (the boundary roots). */
  workspaceRoots?: string[]
}

export interface JudgeToolContractOptions {
  provided: Record<'read_file' | 'search_files' | 'run_command', boolean>
  workspaceRoots?: string[]
}

const DENIED_COMMAND_TEMPLATE =
  'run_command is unavailable in Judge mode: the command could not be proven read-only or a safe verification command. ' +
  'Use read_file / search_files for inspection, or an explicit read-only or verification command form.'

function deny(reason?: string): { error: string } {
  const suffix = reason ? ` ${reason}` : ''
  return { error: `${DENIED_COMMAND_TEMPLATE}${suffix}` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Fail-closed proxy around one inner tool (exported for tests). */
export function wrapReadOnlyTool(
  name: 'read_file' | 'search_files' | 'run_command',
  execute: (input: unknown, options: unknown) => Promise<unknown>,
  classify?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
): (input: unknown, options: unknown) => Promise<unknown> {
  return async (input: unknown, options: unknown) => {
    try {
      if (name === 'run_command') {
        if (!isRecord(input) || typeof input.command !== 'string') {
          return deny()
        }
        const workdir = typeof input.workdir === 'string' ? input.workdir : undefined
        const decision = classify
          ? classify(input.command, workdir)
          : { allowed: false, reason: 'No read-only command policy is configured.' }
        if (!decision.allowed) return deny(decision.reason)
      }
      if ((name === 'read_file' || name === 'search_files') && !isRecord(input))
        return { error: `${name} requires an object input.` }
      const result = await execute(input, options)
      if (isRecord(result) && (result as { paused?: unknown }).paused !== undefined) {
        return deny('The tool requested user approval, which is not available in Judge mode.')
      }
      return result
    } catch (error: unknown) {
      const errorName = error instanceof Error ? error.name : ''
      if (errorName.includes('ApprovalPaused') || errorName.includes('EscalationApproval')) {
        return deny('The tool requested user approval, which is not available in Judge mode.')
      }
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
}

function wrapReadOnly(
  name: 'read_file' | 'search_files' | 'run_command',
  execute: (input: unknown, options: unknown) => Promise<unknown>,
  classify?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
): ToolSet[string] {
  return {
    description: `Read-only ${name} for Judge review.`,
    execute: ((input: unknown, options: unknown) =>
      wrapReadOnlyTool(name, execute, classify)(input, options)) as ToolSet[string]['execute'],
  } as ToolSet[string]
}

/** Fail-closed availability for a PTC tool this toolset does not implement. */
export function buildUnavailableJudgeTool(name: PtcToolName): ToolSet[string] {
  return {
    description: `${name} is unavailable in Judge mode.`,
    execute: (async () => ({
      error:
        `${name} is unavailable in Judge mode; the call was not executed. ` +
        'Gather evidence with the read-only tools this toolset provides instead. Do not retry this call.',
    })) as ToolSet[string]['execute'],
  } as ToolSet[string]
}

/** Builds the inner tool map the PTC bridge routes to (exported for testing). */
export function buildJudgeBridgeTools(
  sourceTools: JudgeToolsetOptions['tools'],
  classify?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
): Partial<Record<PtcToolName, ToolSet[string]>> {
  const wrapped: Partial<Record<PtcToolName, ToolSet[string]>> = {}
  const sources: Array<[PtcToolName, ToolSet[string] | undefined]> = [
    ['read_file', sourceTools.read_file],
    ['search_files', sourceTools.search_files],
    ['run_command', sourceTools.run_command],
  ]
  for (const [name, source] of sources) {
    if (!source?.execute) continue
    const execute = source.execute as (input: unknown, callOptions: unknown) => Promise<unknown>
    const wrappedTool = wrapReadOnly(name, execute, name === 'run_command' ? classify : undefined)
    wrapped[name] = {
      ...wrappedTool,
      inputSchema: source.inputSchema,
      ...(source.toModelOutput ? { toModelOutput: source.toModelOutput } : {}),
    } as ToolSet[string]
  }
  for (const name of PTC_TOOLS) {
    if (wrapped[name]) continue
    wrapped[name] = buildUnavailableJudgeTool(name)
  }
  return wrapped
}

/** The read-only contract appended to the run_program description. */
export function buildJudgeReadOnlyContract(options: JudgeToolContractOptions): string {
  const { provided } = options
  const unavailableLine = (name: PtcToolName) =>
    `- \`${name}\` is unavailable in Judge mode: a call returns a denial error string and is never executed.`
  const capabilityLines: string[] = []
  capabilityLines.push(
    provided.search_files
      ? '- `search_files` is confined to the authorized workspace (the conversation\'s granted working directories). Paths outside it, filesystem roots, traversal into symlinks/junctions, cloud placeholder trees and unrelated directories are denied by the tool runtime with an error string; the denial does not stop your program. Search one workspace subdirectory at a time with a specific query and an `include` filter instead of fanning out across many roots; results are capped.'
      : unavailableLine('search_files')
  )
  capabilityLines.push(
    provided.read_file
      ? '- `read_file` reads files; paths outside the authorized workspace are denied by the tool runtime with an error string; the denial does not stop your program.'
      : unavailableLine('read_file')
  )
  capabilityLines.push(
    provided.run_command
      ? '- `run_command` only accepts commands from two tiers: read-only inspection (for example: Get-Content, Select-String, git grep/log/show/diff, git status) and verification (for example: npm test, pnpm run test, npx tsc --noEmit, vitest, jest, eslint). Verification commands may write build artifacts; `;` chaining and filter pipelines are allowed. Destructive or unrecognized commands are denied with an error string; the denial does not stop your program.'
      : `${unavailableLine('run_command')} Gather evidence with the read-only tools this toolset provides instead.`
  )
  const grantedRoots = (options.workspaceRoots ?? []).filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0
  )
  const rootsLine = grantedRoots.length
    ? `- Authorized workspace roots for this conversation: ${grantedRoots.join(', ')}. Use absolute paths under these roots for read_file and search_files (e.g. "H:\\Lumina Chat\\src"); relative paths resolve against the first authorized root. Every other path is denied. Never probe other drives or guess repository locations.`
    : '- No workspace roots are authorized for this conversation: every file read and search is denied, so answer unverified instead of guessing file locations.'
  return `
## Judge Mode (read-only)
You are reviewing another model's work. Your \`run_program\` is read-only:
${capabilityLines.join('\n')}
${rootsLine}
- You cannot trigger user approval, cannot modify files, and cannot run state-changing commands.
Gather evidence, verify claims against the actual files, and return findings only.
`
}

/** Full Judge run_program description (shared guide + read-only contract). */
export function buildJudgeRunProgramDescription(options: JudgeToolContractOptions): string {
  return RUN_PROGRAM_GUIDE_DESCRIPTION + buildJudgeReadOnlyContract(options)
}
