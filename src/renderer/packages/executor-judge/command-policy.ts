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
    // Split on `||` first, then on single `|`, so `a || b` is not mistaken for
    // two single-pipe segments. `||` pipelines are denied syntax anyway; this
    // only affects the error path.
    const segments = statement
      .split(/\s*\|\s*/) 
      .filter((segment) => segment.length > 0)
      .flatMap((segment) => segment.split(/\s*\|\|\s*/))
      .filter((segment) => segment.length > 0)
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