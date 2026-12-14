/**
 * Executor-Judge Phase 1: read-only Judge toolset.
 *
 * The Judge inspects the repository and gathers verification evidence through
 * the same PTC runtime the Executor uses (`run_program`), but every capability
 * is read-only:
 *
 * - the outer tool surface is exactly one tool, `run_program`, with a
 *   read-only contract in its description;
 * - every in-program call is wrapped in a fail-closed proxy. `read_file` and
 *   `search_files` are safe verbatim. `run_command` is a review capability, so
 *   a command can only pass when a deterministic, conservative command-classifier
 *   proves it read-only inspection or safe verification usage; anything
 *   unrecognized, unsafe, or a parse failure is denied with an error string
 *   returned INTO the program (never a throw, which would break the program's
 *   own error handling).
 * - the proxy never exposes approval-pause errors to the Judge: an approval
 *   requirement inside a Judge call is a policy denial, not a pause, because a
 *   headless side task cannot carry an interactive approval boundary.
 */

import { PTC_TOOLS, type PtcToolName } from '@shared/ptc/protocol'
import type { ToolSet } from 'ai'
import { buildProgrammaticToolCallingTool } from '@/packages/model-calls/toolsets/programmatic-tool-calling'
import type { ProgrammaticToolCallingContext } from '@/packages/model-calls/toolsets/programmatic-tool-calling'

export const JUDGE_PTC_TOOL_NAME = 'run_program'

export interface JudgeRunCommandPolicyDecision {
  allowed: boolean
  /** Reason surfaced to the Judge program when the command is denied. */
  reason?: string
}

export interface JudgeToolsetOptions {
  /** PTC runtime wiring (exec/attach/bridge channels), without the inner tools. */
  context: Omit<ProgrammaticToolCallingContext, 'tools'>
  /** The already-built standalone tools whose execute() the read-only proxy wraps. */
  tools: Partial<Record<'read_file' | 'search_files' | 'run_command', ToolSet[string]>>
  /** Classifies whether one run_command invocation is read-only. */
  classifyRunCommand?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
  /**
   * The session's granted workspace roots (the boundary roots). Disclosed in
   * the readOnlyContract so the Judge knows WHERE the fence is: live runs
   * showed it guessing C:\ and D:\ locations and burning every call on
   * denials while the actual roots went unmentioned.
   */
  workspaceRoots?: string[]
}

export interface JudgeToolset {
  tools: ToolSet
  description: string
}

const DENIED_COMMAND_TEMPLATE =
  'run_command is unavailable in Judge mode: the command could not be proven read-only or a safe verification command. ' +
  'Use read_file / search_files for inspection, or an explicit read-only or verification command form.'

function deny(input: unknown, reason?: string): { error: string } {
  const suffix = reason ? ` ${reason}` : ''
  return { error: `${DENIED_COMMAND_TEMPLATE}${suffix}` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Fail-closed proxy around one inner tool.
 *
 * The Judge's program receives the proxy instead of the real execute():
 * - safe tools pass the call through untouched;
 * - unsafe tools are denied without ever calling the real execute();
 * - thrown errors are converted to `{error}` results, including approval-pause
 *   errors, so a Judge program never carries an interactive pause.
 *
 * Exported for direct testing of the wrapper contract.
 */
export function wrapReadOnlyTool(
  name: 'read_file' | 'search_files' | 'run_command',
  execute: (input: unknown, options: unknown) => Promise<unknown>,
  classify?: (command: string, workdir?: string) => JudgeRunCommandPolicyDecision
): (input: unknown, options: unknown) => Promise<unknown> {
  return async (input: unknown, options: unknown) => {
    try {
      if (name === 'run_command') {
        if (!isRecord(input) || typeof input.command !== 'string') {
          return deny(input)
        }
        const workdir = typeof input.workdir === 'string' ? input.workdir : undefined
        const decision = classify
          ? classify(input.command, workdir)
          : { allowed: false, reason: 'No read-only command policy is configured.' }
        if (!decision.allowed) return deny(input, decision.reason)
      }
      if ((name === 'read_file' || name === 'search_files') && !isRecord(input))
        return { error: `${name} requires an object input.` }
      const result = await execute(input, options)
      if (isRecord(result) && (result as { paused?: unknown }).paused !== undefined) {
        // An inner approval boundary surfaced as data instead of a throw. The
        // Judge cannot answer approvals, so treat it as a denial.
        return deny(input, 'The tool requested user approval, which is not available in Judge mode.')
      }
      return result
    } catch (error: unknown) {
      const errorName = error instanceof Error ? error.name : ''
      if (errorName.includes('ApprovalPaused') || errorName.includes('EscalationApproval')) {
        return deny(input, 'The tool requested user approval, which is not available in Judge mode.')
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

/**
 * Fail-closed availability for a PTC tool this toolset does not implement.
 *
 * The worker realm always offers read_file, search_files and run_command to a
 * program (assets/ptc/ptc-worker.mjs), while a Judge toolset may register only
 * a subset (the desktop toolset ships no run_command). A call to an unregistered
 * tool would otherwise fail at the bridge with the runtime's generic
 * "tool X is not available" (observed live: the shared PTC description still
 * promises run_command, so Judge programs call it and burn a cycle). This stub
 * answers such a call with an explicit Judge-mode denial - an error string
 * returned INTO the program, matching the read-only proxy contract - so the
 * model learns what to use instead and the denial never stops its program.
 */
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

/**
 * Builds the inner tool map the PTC bridge routes to: read-only wrapped sources
 * for every registered tool, plus fail-closed denial stubs for every PTC tool
 * the toolset does not implement. Exported for direct testing of the
 * availability contract.
 */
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

/**
 * Builds the Judge's toolset: a read-only `run_program` that reuses the local
 * PTC runtime. Every inner tool goes through the read-only proxy, including
 * nested PTC programs, because the wrapped executes are the only tool
 * implementations the runtime can reach.
 */
export function buildJudgeToolset(options: JudgeToolsetOptions): JudgeToolset {
  const { context, tools: sourceTools } = options
  const wrapped = buildJudgeBridgeTools(sourceTools, options.classifyRunCommand)
  const provided = {
    read_file: !!sourceTools.read_file?.execute,
    search_files: !!sourceTools.search_files?.execute,
    run_command: !!sourceTools.run_command?.execute,
  }

  const ptc = buildProgrammaticToolCallingTool({
    ...context,
    tools: wrapped,
  })

  // The contract must describe exactly what this toolset implements: the shared
  // PTC description promises all three inner functions, so any capability the
  // Judge lacks is stated here as an explicit denial instead of left to the
  // runtime's generic "tool not available" bridge error.
  const unavailableLine = (name: PtcToolName) =>
    `- \`${name}\` is unavailable in Judge mode: a call returns a denial error string and is never executed.`
  const capabilityLines: string[] = []
  capabilityLines.push(
    provided.search_files
      ? '- \`search_files\` is confined to the authorized workspace (the conversation\'s granted working directories). Paths outside it, filesystem roots, traversal into symlinks/junctions, cloud placeholder trees and unrelated directories are denied by the tool runtime with an error string; the denial does not stop your program. Search one workspace subdirectory at a time with a specific query and an \`include\` filter instead of fanning out across many roots; results are capped.'
      : unavailableLine('search_files')
  )
  capabilityLines.push(
    provided.read_file
      ? '- \`read_file\` reads files; paths outside the authorized workspace are denied by the tool runtime with an error string; the denial does not stop your program.'
      : unavailableLine('read_file')
  )
  capabilityLines.push(
    provided.run_command
      ? '- \`run_command\` only accepts commands from two tiers: read-only inspection (for example: Get-Content, Select-String, git grep/log/show/diff, git status) and verification (for example: npm test, pnpm run test, npx tsc --noEmit, vitest, jest, eslint). Verification commands may write build artifacts; \`;\` chaining and filter pipelines are allowed. Destructive or unrecognized commands are denied with an error string; the denial does not stop your program.'
      : `${unavailableLine('run_command')} Gather evidence with the read-only tools this toolset provides instead.`
  )

  // The authorized roots, named explicitly. Without them the Judge only knows
  // paths outside the fence are denied and never learns which absolute paths
  // to try (observed live: ~150 calls guessing drives, zero touching H:\).
  const grantedRoots = (options.workspaceRoots ?? []).filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0
  )
  const rootsLine = grantedRoots.length
    ? `- Authorized workspace roots for this conversation: ${grantedRoots.join(', ')}. Use absolute paths under these roots for read_file and search_files (e.g. "H:\\Lumina Chat\\src"); relative paths resolve against the first authorized root. Every other path is denied. Never probe other drives or guess repository locations.`
    : '- No workspace roots are authorized for this conversation: every file read and search is denied, so answer unverified instead of guessing file locations.'

  const readOnlyContract = `
## Judge Mode (read-only)
You are reviewing another model's work. Your \`run_program\` is read-only:
${capabilityLines.join('\n')}
${rootsLine}
- You cannot trigger user approval, cannot modify files, and cannot run state-changing commands.
Gather evidence, verify claims against the actual files, and return findings only.
`

  const contract = ptc.description + readOnlyContract
  return {
    // The Judge model only ever sees TOOL descriptions: fold the read-only
    // contract into the run_program tool itself, so the capability denials and
    // the authorized roots actually reach the model (observed regression: the
    // contract was returned beside the tools and dropped by every consumer,
    // leaving the Judge without the workspace anchor).
    tools: { [JUDGE_PTC_TOOL_NAME]: { ...ptc.tool, description: contract } as ToolSet[string] },
    description: contract,
  }
}