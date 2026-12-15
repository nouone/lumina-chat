/**
 * Executor-Judge Phase 1: conservative read-only command classifier.
 *
 * The Judge's `run_command` capability is gated by a deterministic, fail-closed
 * policy: a command is allowed only when the classifier can prove it read-only.
 * Unknown syntax, parse failures, and any denied construct reject the command.
 *
 * The policy is deliberately narrow:
 * - one pipeline of simple PowerShell statements separated by `;`;
 * - `|` and `||` connect filters (Where-Object, Select-Object, Select-String,
 *   Measure-Object, Sort-Object, Format-*, Out-String, Group-Object) or
 *   allow-listed read-only cmdlets/executables;
 * - `&&`, newlines, subexpressions `$(...)`, script blocks `{...}`, redirections
 *   (`>`, `<`), assignment (`=` except in parameter positions), here-strings and
 *   backtick escapes are rejected;
 * - the built-in read-only allow-list is a fixed list (content/search/git
 *   inspection); `git` subcommands are additionally gated by their own list.
 */

export interface CommandClassification {
  allowed: boolean
  reason?: string
}

const FILTER_CMDLETS = new Set([
  'where-object',
  'select-object',
  'select-string',
  'measure-object',
  'sort-object',
  'format-table',
  'format-list',
  'format-wide',
  'out-string',
  'group-object',
])

const READ_ONLY_CMDLETS = new Set([
  'get-content',
  'get-childitem',
  'get-item',
  'get-member',
  'write-output',
  'write-host',
  'get-location',
  'get-date',
  'test-path',
  'get-acl',
  'get-process',
  'git',
  'rg',
  'grep',
  'findstr',
  'type',
  'cat',
  'more',
  'find',
  'ls',
  'dir',
  'echo',
])

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'grep',
  'log',
  'show',
  'diff',
  'status',
  'blame',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'describe',
  'shortlog',
  'tag',
  'branch',
  'config',
])

/**
 * Git subcommands that mutate state or reach the network, denied even when the
 * subcommand token itself appears read-only (for example `git branch -D`).
 * `config` is read-only only with `--get`/`--list`/`-l`/`-l --`.
 */
const GIT_DENIED_FLAGS = ['-D', '--delete', '-m', '--move', '-M']

/**
 * Tier 2 (verification): commands that may write build artifacts (test
 * output, typecheck caches, installed dependencies) but cannot edit source
 * or perform destructive operations. Gated by an executable allow-list and
 * subcommand shapes; the global syntax rules still apply.
 */
const VERIFICATION_EXECUTABLES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'vitest',
  'jest',
  'mocha',
  'tsc',
  'eslint',
])

const PACKAGE_MANAGER_SUBCOMMANDS = new Set(['test', 'run', 'install', 'ci'])

const NPX_VERIFICATION_TOOLS = new Set(['tsc', 'vitest', 'jest', 'eslint', 'mocha'])

/** Flags that turn a verification command into a long-running watcher. */
const VERIFICATION_DENIED_FLAGS = ['-w', '--watch']

/** Split one statement on `|` / `||`, dropping empty segments. */
function splitPipelineSegments(statement: string): string[] {
  return statement
    .split(/\s*\|\s*/)
    .filter((segment) => segment.length > 0)
    .flatMap((segment) => segment.split(/\s*\|\|\s*/))
    .filter((segment) => segment.length > 0)
}

/** Repo scripts the local tier may run through a package manager (`pnpm run test:unit`, ...). */
const LOCAL_SCRIPT_PATTERN = /^(test|lint|typecheck|type-check|tsc|check|build)(:[\w.-]+)*$/i

/** Whether a verification executable is used in an allowed shape. `local` also rules out anything that installs. */
function isVerificationUsage(commandName: string, args: string[], local = false): boolean {
  if (commandName === 'npm' || commandName === 'pnpm' || commandName === 'yarn') {
    const sub = args[0]?.toLowerCase()
    if (local) {
      if (sub === 'exec') {
        if (!NPX_VERIFICATION_TOOLS.has(args[1]?.toLowerCase() ?? '')) return false
      } else if (sub === 'run') {
        if (!args[1] || !LOCAL_SCRIPT_PATTERN.test(args[1])) return false
      } else if (sub !== 'test') {
        return false
      }
    } else {
      if (!sub || !PACKAGE_MANAGER_SUBCOMMANDS.has(sub)) return false
      // `run` needs a script name from the repo's own package.json.
      if (sub === 'run' && !args[1]) return false
    }
  } else if (commandName === 'npx') {
    const tool = args[0]?.toLowerCase()
    if (!tool || !NPX_VERIFICATION_TOOLS.has(tool)) return false
  }
  // vitest/jest/mocha/tsc/eslint: any arguments, except watcher flags.
  return !args.some((arg) => VERIFICATION_DENIED_FLAGS.includes(arg.toLowerCase()))
}

function splitTopLevel(input: string): string[] {
  // Split on `;` outside quotes. Any quote imbalance or a `$(` / `{` is handled
  // by the validators before splitting, so this stays simple.
  const parts: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === ';' && !inSingle && !inDouble) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

function assertNoDeniedSyntax(command: string): string | null {
  if (command.includes('&&') || command.includes('|&')) return '&& and |& are not allowed'
  if (/\|\s*\|/.test(command)) return '|| pipelines are not allowed'
  if (command.includes('`')) return 'backtick escapes are not allowed'
  if (command.includes('$(') || command.includes('${')) return 'subexpression interpolation is not allowed'
  if (command.includes('{') || command.includes('}')) return 'script blocks are not allowed'
  if (command.includes('"@') || command.includes("'@") || command.includes('@\"') || command.includes("@'"))
    return 'here-strings are not allowed'
  if (/[<>]/.test(command)) return 'redirection is not allowed'
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '\n' && !inSingle && !inDouble) return 'multi-line commands are not allowed'
  }
  if (inSingle || inDouble) return 'unbalanced quotes are not allowed'
  return null
}

interface TokenAnalysis {
  commandName: string
  arguments: string[]
}

function analyzeCommand(token: string): TokenAnalysis | { error: string } {
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let hasToken = false
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      hasToken = true
      current += ch
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      hasToken = true
      current += ch
    } else if ((ch === ' ' || ch === '\t') && !inSingle && !inDouble) {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else {
      hasToken = true
      current += ch
    }
  }
  if (inSingle || inDouble) return { error: 'unbalanced quotes in command token' }
  if (current) tokens.push(current)
  if (!tokens.length || !hasToken) return { error: 'empty command token' }
  const first = tokens[0]
  // Bare `x=1` tokens are assignments; `-Name=value` parameter positions are fine.
  for (const arg of tokens.slice(1)) {
    if (/^[A-Za-z0-9_.]+=[^=]/.test(arg) && !arg.startsWith('-')) return { error: `assignment token denied: ${arg}` }
  }
  return { commandName: first.toLowerCase(), arguments: tokens.slice(1) }
}

function classifyGit(args: string[]): string | null {
  if (!args.length) return 'git requires a subcommand'
  const sub = args[0].toLowerCase()
  if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return `git ${sub} is not a read-only git subcommand`
  if (sub === 'tag' || sub === 'branch') {
    // Only listing forms are allowed.
    const listing = args.some((arg) => arg === '-l' || arg === '--list')
    if (!listing) return `git ${sub} without a listing flag is denied`
  }
  if (sub === 'config') {
    const reading = args.some((arg) => arg === '--get' || arg === '--list' || arg === '-l' || arg === '-l --')
    if (!reading) return 'git config requires --get/--list to be read-only'
  }
  for (const arg of args.slice(1)) {
    if (GIT_DENIED_FLAGS.includes(arg)) return `git ${sub} with ${arg} is denied`
  }
  return null
}

/**
 * Classify one PowerShell command string. Fail-closed: when any part of the
 * command cannot be proven read-only, `allowed` is false with a reason.
 */
export function classifyRunCommandReadOnly(command: string, _workdir?: string): CommandClassification {
  const denied = assertNoDeniedSyntax(command)
  if (denied) return { allowed: false, reason: `Denied syntax: ${denied}.` }

  const statements = splitTopLevel(command)
  if (!statements.length) return { allowed: false, reason: 'Empty command.' }

  for (const statement of statements) {
    const segments = splitPipelineSegments(statement)
    if (!segments.length) return { allowed: false, reason: 'Empty pipeline segment.' }
    let first = true
    for (const segment of segments) {
      const analysis = analyzeCommand(segment)
      if ('error' in analysis) return { allowed: false, reason: `Denied: ${analysis.error}.` }
      const isFilter = FILTER_CMDLETS.has(analysis.commandName)
      const isReadonly = READ_ONLY_CMDLETS.has(analysis.commandName)
      if (!first && !isFilter) {
        return { allowed: false, reason: `Pipeline segment "${analysis.commandName}" is not a read-only filter.` }
      }
      if (isFilter) {
        // A filter may only consume the pipeline; chaining further commands
        // after it is treated as a new statement only via `;` (already split).
        continue
      }
      if (!isReadonly) {
        return {
          allowed: false,
          reason: `Command "${analysis.commandName}" is not on the read-only allow-list.`,
        }
      }
      if (analysis.commandName === 'git') {
        const gitDenied = classifyGit(analysis.arguments)
        if (gitDenied) return { allowed: false, reason: `Denied: ${gitDenied}.` }
      }
      first = false
    }
  }
  return { allowed: true }
}

/**
 * Judge-mode command policy: two tiers, still fail-closed.
 *
 * Tier 1 (read-only inspection): identical to `classifyRunCommandReadOnly`.
 * Tier 2 (verification): package-manager and test/typecheck/lint commands
 * that may write build artifacts but cannot edit source or run destructive
 * operations. A command is allowed when every statement segment is a filter,
 * a read-only command, or a valid verification usage; anything else is
 * denied. Chaining with `;` and filter pipelines after a verification
 * command are allowed (`pnpm test; npx tsc --noEmit`).
 */
export function classifyJudgeRunCommand(command: string, _workdir?: string): CommandClassification {
  return classifyVerificationCommand(command, false)
}

/**
 * Executor local tier: what a run that has read untrusted content may still run
 * without destination checks, because none of it reaches the network by design.
 * Read-only inspection, test/typecheck/lint runners (no install, no `ci`, no watchers),
 * repo scripts named test/lint/typecheck/check/build, and local git `add` and `commit`.
 * Never `push`, `fetch`, `pull`, `remote`, `clone` or `config`-writes.
 */
export function classifyLocalRunCommand(command: string, _workdir?: string): CommandClassification {
  return classifyVerificationCommand(command, true)
}

/**
 * Commands the executor may run without an approval prompt: vitest only
 * (`vitest`, `npx vitest`, `pnpm|npm|yarn exec vitest`), optionally followed by
 * read-only filters. Everything else still follows the normal approval path.
 */
export function classifyVitestRunCommand(command: string): CommandClassification {
  const local = classifyLocalRunCommand(command)
  if (!local.allowed) return local
  for (const statement of splitTopLevel(command)) {
    for (const [index, segment] of splitPipelineSegments(statement).entries()) {
      const analysis = analyzeCommand(segment)
      if ('error' in analysis) return { allowed: false, reason: `Denied: ${analysis.error}.` }
      const name = analysis.commandName
      const args = analysis.arguments.map((arg) => arg.toLowerCase())
      if (index > 0 && FILTER_CMDLETS.has(name)) continue
      const isVitest =
        name === 'vitest' ||
        (name === 'npx' && args[0] === 'vitest') ||
        ((name === 'pnpm' || name === 'npm' || name === 'yarn') && args[0] === 'exec' && args[1] === 'vitest')
      if (!isVitest) return { allowed: false, reason: 'Only vitest runs skip the approval prompt.' }
    }
  }
  return { allowed: true }
}

function classifyVerificationCommand(command: string, local: boolean): CommandClassification {
  const denied = assertNoDeniedSyntax(command)
  if (denied) return { allowed: false, reason: `Denied syntax: ${denied}.` }

  const statements = splitTopLevel(command)
  if (!statements.length) return { allowed: false, reason: 'Empty command.' }

  for (const statement of statements) {
    const segments = splitPipelineSegments(statement)
    if (!segments.length) return { allowed: false, reason: 'Empty pipeline segment.' }
    let first = true
    for (const segment of segments) {
      const analysis = analyzeCommand(segment)
      if ('error' in analysis) return { allowed: false, reason: `Denied: ${analysis.error}.` }
      const isFilter = FILTER_CMDLETS.has(analysis.commandName)
      if (!first && !isFilter) {
        return { allowed: false, reason: `Pipeline segment "${analysis.commandName}" is not a read-only filter.` }
      }
      if (isFilter) continue
      if (READ_ONLY_CMDLETS.has(analysis.commandName)) {
        if (analysis.commandName === 'git') {
          const sub = analysis.arguments[0]?.toLowerCase()
          const localWrite = local && (sub === 'add' || sub === 'commit')
          const gitDenied = localWrite ? null : classifyGit(analysis.arguments)
          if (gitDenied) return { allowed: false, reason: `Denied: ${gitDenied}.` }
        }
        first = false
        continue
      }
      if (VERIFICATION_EXECUTABLES.has(analysis.commandName)) {
        if (!isVerificationUsage(analysis.commandName, analysis.arguments, local)) {
          return {
            allowed: false,
            reason: `"${analysis.commandName}" is only allowed for verification usage (test, run, install, ci, or a test/typecheck/lint tool); watcher flags are denied.`,
          }
        }
        first = false
        continue
      }
      return {
        allowed: false,
        reason: `Command "${analysis.commandName}" is not on the read-only or verification allow-list.`,
      }
    }
  }
  return { allowed: true }
}