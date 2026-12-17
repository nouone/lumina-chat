/**
 * Shared tool policy: the pure policy code used by both the renderer tool
 * admission path and main-side admission.
 *
 * Sections:
 * - command classifier (read-only, judge verification, local tier, vitest no-prompt)
 * - approval eligibility inputs (always-ask matching, safe-command whitelist,
 *   AI auto-approval eligibility)
 * - blocked-site, protected-resource and forbidden-effect checks
 * - taint helpers and the pure pre-dispatch policy decision
 *
 * Fail-closed: unknown commands, syntax, or resources are denied.
 */

import { SAFETY_SETTINGS_FILE, type SafetyLists } from './safety-lists'
import type { ToolActionClass } from './tool-admission'
import type { CommandApprovalMode } from './types/command-execution'

// ── Command classifier ──────────────────────────────────────────────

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

const PACKAGE_MANAGER_SUBCOMMANDS = new Set(['test', 'run'])

const NPX_VERIFICATION_TOOLS = new Set(['tsc', 'vitest', 'jest', 'eslint', 'mocha'])

/** Flags that turn a verification command into a long-running watcher. */
const VERIFICATION_DENIED_FLAGS = ['-w', '--watch']

/**
 * Split one statement on `|` / `||` outside quotes, dropping empty segments.
 * Quote-aware like `splitTopLevel`: a `|` inside quotes is part of the
 * argument (for example `Select-String -Pattern "a|b"`), not a pipeline.
 */
function splitPipelineSegments(statement: string): string[] {
  const parts: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '|' && !inSingle && !inDouble) {
      parts.push(current)
      current = ''
      // `||` is already denied syntax before splitting; consume it so the
      // empty middle segment matches the previous behaviour.
      if (statement[i + 1] === '|') i++
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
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
  if (command.includes('"@') || command.includes("'@") || command.includes('@"') || command.includes("@'"))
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
  // The `-C <path>` global option only relocates the repository, so the
  // subcommand is whatever follows it. No other global option is accepted:
  // `-c` sets arbitrary config and `--exec-path` changes which binary runs.
  let subIndex = 0
  if (args[0] === '-C') {
    if (!args[1]) return 'git -C requires a path'
    subIndex = 2
  }
  if (subIndex >= args.length) return 'git requires a subcommand'
  const sub = args[subIndex].toLowerCase()
  if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return `git ${sub} is not a read-only git subcommand`
  if (sub === 'tag' || sub === 'branch') {
    // Only listing forms are allowed.
    const listing = args.slice(subIndex + 1).some((arg) => arg === '-l' || arg === '--list')
    if (!listing) return `git ${sub} without a listing flag is denied`
  }
  if (sub === 'config') {
    const reading = args
      .slice(subIndex + 1)
      .some((arg) => arg === '--get' || arg === '--list' || arg === '-l' || arg === '-l --')
    if (!reading) return 'git config requires --get/--list to be read-only'
  }
  for (const arg of args.slice(subIndex + 1)) {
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
  // Local-only verification shape: no install/ci, no local git writes.
  return classifyVerificationCommand(command, true, false)
}

/**
 * Executor local tier: what a run that has read untrusted content may still run
 * without destination checks, because none of it reaches the network by design.
 * Read-only inspection, test/typecheck/lint runners (no install, no `ci`, no watchers),
 * repo scripts named test/lint/typecheck/check/build, and local git `add` and `commit`.
 * Never `push`, `fetch`, `pull`, `remote`, `clone` or `config`-writes.
 */
export function classifyLocalRunCommand(command: string, _workdir?: string): CommandClassification {
  return classifyVerificationCommand(command, true, true)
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

function classifyVerificationCommand(command: string, local: boolean, localGitWrites = true): CommandClassification {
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
          const localWrite = local && localGitWrites && (sub === 'add' || sub === 'commit')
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
            reason: `"${analysis.commandName}" is only allowed for verification usage (test, run, exec, or a test/typecheck/lint tool); install/ci and watcher flags are denied.`,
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

// ── Approval eligibility inputs ─────────────────────────────────────

export function requiresCommandApproval(source: string, entries: readonly string[]): boolean {
  const text = source.toLowerCase().replace(/\s+/g, ' ')
  return entries.some((entry) => {
    const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^\\w.-])${escaped}(?=$|[^\\w.-])`).test(text)
  })
}

export function tokenizeShellWords(input: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false

  for (const char of input) {
    if (char === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (/\s/.test(char) && !inSingle && !inDouble) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += char
  }

  if (inSingle || inDouble) return null
  if (current) tokens.push(current)
  return tokens
}

export function extractCommandBaseName(commandToken: string): string {
  return commandToken.split('/').pop() ?? ''
}

// ── Safe-command whitelist (auto-approval) ──────────────────────────

/**
 * Whitelist rules for auto-approving safe user_exec commands.
 *
 * A command is auto-approved only when EVERY sub-command in the pipeline
 * (or compound expression) is read-only and matches the whitelist.
 *
 * Safety invariants:
 * - No output redirection (>, >>) except safe discards (>/dev/null, 2>&1)
 * - No command substitution ($(...) or backticks)
 * - No process substitution (<(...))
 * - Compound commands (|, &&, ||) require ALL parts to be safe
 * - Subcommand-aware matching for tools like git, docker, npm, etc.
 */

// ── Simple read-only commands (no subcommand check needed) ──────────

const SAFE_COMMANDS = new Set([
  // filesystem info (read-only)
  'ls',
  'pwd',
  'tree',
  'file',
  'stat',
  'du',
  'df',
  'find',
  'locate',
  'realpath',
  'dirname',
  'basename',
  'readlink',

  // text / stream processing
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'column',
  'fmt',
  'fold',
  'nl',
  'rev',
  'tac',
  'paste',
  'join',
  'comm',
  'expand',
  'unexpand',

  // search
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',

  // structured text processing
  'jq',
  'yq',
  'xq',

  // diff & compare
  'diff',
  'cmp',
  'md5sum',
  'md5',
  'sha256sum',
  'shasum',
  'b2sum',
  'cksum',

  // system info
  'date',
  'cal',
  'whoami',
  'id',
  'groups',
  'hostname',
  'uname',
  'uptime',
  'arch',
  'nproc',
  'lsb_release',
  'sw_vers',
  'sysctl',
  'vm_stat',

  // process info (read-only)
  'ps',
  'top',
  'htop',
  'pgrep',
  'lsof',

  // version / help
  'which',
  'where',
  'type',
  'whence',
  'man',
  'help',
  'info',

  // misc
  'echo',
  'printf',
  'true',
  'false',
  'test',
  '[',
  'expr',
  'seq',
  'yes',
  'printenv',
])

// ── Subcommand-aware rules ──────────────────────────────────────────

/** For commands that need subcommand-level matching: base → set of safe subcommands */
const SAFE_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set([
    'status',
    'log',
    'diff',
    'show',
    'shortlog',
    'describe',
    'rev-parse',
    'rev-list',
    'ls-files',
    'ls-tree',
    'ls-remote',
    'name-rev',
    'blame',
    'reflog',
    'cat-file',
    'count-objects',
    'for-each-ref',
  ]),
  docker: new Set(['ps', 'images', 'inspect', 'logs', 'version', 'info', 'stats', 'top', 'port', 'diff']),
  npm: new Set(['list', 'ls', 'view', 'info', 'show', 'outdated', 'audit', 'explain', 'why']),
  pnpm: new Set(['list', 'ls', 'view', 'info', 'show', 'outdated', 'audit', 'explain', 'why']),
  yarn: new Set(['list', 'info', 'why', 'outdated']),
  cargo: new Set(['tree', 'metadata', 'version', 'search', 'info']),
  go: new Set(['version', 'list', 'doc']),
  rustc: new Set(['--version', '-V', '--print']),
  java: new Set(['--version', '-version']),
  swift: new Set(['--version']),
  kubectl: new Set(['get', 'describe', 'logs', 'top', 'version', 'explain', 'api-resources', 'api-versions']),
  brew: new Set(['list', 'ls', 'info', 'search', 'outdated', 'config', 'doctor', 'deps']),
  apt: new Set(['list', 'show', 'search', 'depends', 'rdepends', 'policy']),
  pip: new Set(['list', 'show', 'freeze', 'check']),
  pip3: new Set(['list', 'show', 'freeze', 'check']),
  systemctl: new Set(['status', 'list-units', 'list-unit-files', 'is-active', 'is-enabled', 'show']),
  launchctl: new Set(['list', 'print']),
}

// ── Dangerous flags that make otherwise-safe commands unsafe ────────

const DANGEROUS_FLAGS: Record<string, string[]> = {
  sed: ['-i', '--in-place'],
  find: ['-delete', '-exec', '-execdir', '-ok', '-okdir'],
  git: ['--output'],
  xargs: [], // xargs itself can execute anything — always block
}

/** Any command with only one of these flags is safe (e.g. `rustup --version`) */
const VERSION_HELP_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h'])

// ── Shell metacharacter detection ───────────────────────────────────

const UNSAFE_PATTERNS = [
  /[\r\n]/,
  /`/,
  /\$\(/,
  /<\(/,
  />\(/,
  /\bsudo\b/,
  /\bsu\b/,
  /\beval\b/,
  /\bsource\b/,
  /\bdbus-send\b/,
  /\bosascript\b/,
]

/**
 * Safe redirect patterns stripped before checking for unsafe `>`.
 * Matches: 2>/dev/null, 2>>/dev/null, >/dev/null, &>/dev/null, 2>&1, 1>&2
 */
const SAFE_REDIRECT_PATTERN = /&?>>?\s*\/dev\/null|\d*>>?\s*\/dev\/null|\d+>&\d+/g

// ── Core logic ──────────────────────────────────────────────────────

/**
 * Check if a full shell command string is safe to auto-approve.
 */
export function isCommandAutoApprovable(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false

  // Quick reject: unsafe shell metacharacters
  for (const pattern of UNSAFE_PATTERNS) {
    if (pattern.test(trimmed)) return false
  }

  // Check for unsafe redirections: strip safe ones (2>/dev/null, >/dev/null, 2>&1),
  // then reject if any `>` remains (meaning it writes to a real file).
  const withoutSafeRedirects = trimmed.replace(SAFE_REDIRECT_PATTERN, '')
  if (/>/.test(withoutSafeRedirects)) return false

  // Split on compound operators: |, &&, ||, ;
  // Each segment must independently be safe.
  const segments = splitCompoundCommand(trimmed)
  return segments.every(isSegmentSafe)
}

/**
 * Split a command by shell compound operators (|, &&, ||, ;).
 * This is a simplified parser — it doesn't handle quoted strings perfectly,
 * but errs on the side of caution (failing to split means the whole command
 * is checked as one segment, which is stricter).
 */
function splitCompoundCommand(cmd: string): string[] {
  const segments: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let i = 0

  while (i < cmd.length) {
    const ch = cmd[i]

    // Track quoting
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      i++
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      i++
      continue
    }

    // Only split outside quotes
    if (!inSingle && !inDouble) {
      if (ch === '|' && cmd[i + 1] === '|') {
        segments.push(current)
        current = ''
        i += 2
        continue
      }
      if (ch === '&' && cmd[i + 1] === '&') {
        segments.push(current)
        current = ''
        i += 2
        continue
      }
      if (ch === '|' || ch === ';') {
        segments.push(current)
        current = ''
        i++
        continue
      }
    }

    current += ch
    i++
  }

  if (current.trim()) segments.push(current)
  return segments.map((s) => s.trim()).filter(Boolean)
}

/**
 * Check if a single command segment (no pipes/compounds) is safe.
 */
function isSegmentSafe(segment: string): boolean {
  // Tokenize respecting quotes
  const tokens = tokenizeShellWords(segment)
  if (!tokens || tokens.length === 0) return false

  const baseCmd = extractCommandBaseName(tokens[0])
  const args = tokens.slice(1)

  if (baseCmd === 'env') {
    return args.length === 0 || (args.length === 1 && VERSION_HELP_FLAGS.has(args[0]))
  }

  if (baseCmd === 'command') {
    return (
      args.length >= 2 && (args[0] === '-v' || args[0] === '-V') && args.slice(1).every((arg) => !arg.startsWith('-'))
    )
  }

  if (baseCmd === 'git') return isSafeGitCommand(args)
  if (baseCmd === 'npm' || baseCmd === 'pnpm' || baseCmd === 'yarn') {
    return isSafePackageManagerCommand(baseCmd, args)
  }
  if (baseCmd === 'pip' || baseCmd === 'pip3') return isSafePipCommand(args)
  if (baseCmd === 'docker') return isSafeDockerCommand(args)
  if (baseCmd === 'kubectl') return isSafeKubectlCommand(args)
  if (baseCmd === 'go' && args[0] === 'env')
    return !args.slice(1).some((arg) => arg.startsWith('-w') || arg.startsWith('-u'))

  // Simple safe command (no subcommand check)
  if (SAFE_COMMANDS.has(baseCmd)) {
    return !hasDangerousFlags(baseCmd, args)
  }

  // Subcommand-aware check
  const safeSubs = SAFE_SUBCOMMANDS[baseCmd]
  if (safeSubs && args.length > 0) {
    const subCmd = args[0]
    if (safeSubs.has(subCmd)) {
      return !hasDangerousFlags(baseCmd, args)
    }
  }

  if (args.length === 1 && VERSION_HELP_FLAGS.has(args[0])) {
    return true
  }

  return false
}

function isSafeGitCommand(args: string[]): boolean {
  const subCommand = args[0]
  const subArgs = args.slice(1)
  if (!subCommand) return false

  const unconditionallyReadOnly = SAFE_SUBCOMMANDS.git
  if (unconditionallyReadOnly.has(subCommand)) return !hasDangerousFlags('git', subArgs)

  switch (subCommand) {
    case 'branch': {
      const mutatingFlags = new Set([
        '-d',
        '-D',
        '-m',
        '-M',
        '-c',
        '-C',
        '--delete',
        '--move',
        '--copy',
        '--edit-description',
        '--unset-upstream',
      ])
      if (subArgs.some((arg) => mutatingFlags.has(arg) || arg.startsWith('--set-upstream-to'))) return false
      return (
        subArgs.length === 0 ||
        subArgs.every((arg) => arg.startsWith('-')) ||
        subArgs.includes('--list') ||
        subArgs.includes('-l')
      )
    }
    case 'tag':
      return (
        !subArgs.some((arg) => arg === '--delete' || arg === '-d' || arg === '--force' || arg === '-f') &&
        (subArgs.length === 0 || subArgs[0] === '--list' || subArgs[0] === '-l')
      )
    case 'remote':
      return (
        subArgs.length === 0 ||
        subArgs.every((arg) => arg === '-v' || arg === '--verbose') ||
        subArgs[0] === 'show' ||
        subArgs[0] === 'get-url'
      )
    case 'stash':
      return subArgs[0] === 'list' || subArgs[0] === 'show'
    case 'config': {
      const readFlags = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--show-scope'])
      return (
        subArgs.some((arg) => readFlags.has(arg)) && !subArgs.some((arg) => arg === '--unset' || arg === '--unset-all')
      )
    }
    case 'worktree':
      return subArgs[0] === 'list'
    default:
      return false
  }
}

function isSafePackageManagerCommand(packageManager: 'npm' | 'pnpm' | 'yarn', args: string[]): boolean {
  const [subCommand, configAction] = args
  if (!subCommand) return false
  if (subCommand === 'config') return configAction === 'get' || configAction === 'list' || configAction === 'ls'
  if (subCommand === 'audit' && args.slice(1).some((arg) => arg === '--fix' || arg.startsWith('--fix='))) return false
  return SAFE_SUBCOMMANDS[packageManager].has(subCommand)
}

function isSafePipCommand(args: string[]): boolean {
  const [subCommand, configAction] = args
  if (!subCommand) return false
  if (subCommand === 'config') return configAction === 'get' || configAction === 'list' || configAction === 'debug'
  return SAFE_SUBCOMMANDS.pip.has(subCommand)
}

function isSafeDockerCommand(args: string[]): boolean {
  const [subCommand, imageAction] = args
  if (!subCommand) return false
  if (subCommand === 'image') {
    return imageAction === 'ls' || imageAction === 'list' || imageAction === 'inspect' || imageAction === 'history'
  }
  return SAFE_SUBCOMMANDS.docker.has(subCommand)
}

function isSafeKubectlCommand(args: string[]): boolean {
  const [subCommand, configAction] = args
  if (!subCommand) return false
  if (subCommand === 'config') {
    return configAction === 'view' || configAction === 'get-contexts' || configAction === 'current-context'
  }
  return SAFE_SUBCOMMANDS.kubectl.has(subCommand)
}

function hasDangerousFlags(baseCmd: string, args: string[]): boolean {
  const dangerous = DANGEROUS_FLAGS[baseCmd]
  if (!dangerous) return false
  if (dangerous.length === 0) return true // command itself is dangerous (like xargs)
  return args.some((arg) =>
    dangerous.some((flag) => arg === flag || arg.startsWith(`${flag}=`) || (flag === '-i' && arg.startsWith('-i')))
  )
}

// ── AI auto-approval eligibility ────────────────────────────────────

const BLOCKED_EXECUTABLES = new Set([
  // Shells, interpreters, and arbitrary code runners
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'eval',
  'source',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
  'osascript',
  'powershell',
  'pwsh',

  // Command wrappers and package/script runners
  'command',
  'env',
  'xargs',
  'npx',
  'pnpx',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'awk',
  'gawk',
  'sed',
  'find',
  'git',
  'docker',
  'kubectl',
  'brew',
  'pip',
  'pip3',
  'cargo',
  'go',

  // Remote access, downloads, and network execution
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'nc',
  'ncat',
  'netcat',

  // Privilege, system, process, and destructive operations
  'sudo',
  'su',
  'launchctl',
  'systemctl',
  'kill',
  'killall',
  'pkill',
  'rm',
  'dd',
  'mkfs',
  'diskutil',
  'chmod',
  'chown',
  'chgrp',
  'useradd',
  'userdel',
  'usermod',
])

const UNSAFE_SHELL_SYNTAX = /[\r\n`$|;&<>*?{}]/

export interface AiAutoApprovalEligibility {
  eligible: boolean
  reason?: string
}

/**
 * Code-enforced maximum-impact boundary for AI approval.
 *
 * This intentionally does not try to prove a command safe. It only prevents
 * clearly high-impact or injection-friendly command classes from being
 * auto-approved even if the model returns an approve assessment.
 */
export function getAiAutoApprovalEligibility(command: string): AiAutoApprovalEligibility {
  const trimmed = command.trim()
  if (!trimmed) return { eligible: false, reason: 'empty_command' }

  if (UNSAFE_SHELL_SYNTAX.test(trimmed)) {
    return { eligible: false, reason: 'complex_shell_syntax' }
  }

  const tokens = tokenizeShellWords(trimmed)
  if (!tokens || tokens.length === 0) {
    return { eligible: false, reason: 'unparseable_command' }
  }

  const executableToken = tokens[0]
  if (executableToken.includes('/') || executableToken.startsWith('.')) {
    return { eligible: false, reason: 'direct_executable_path' }
  }

  const executable = executableToken.toLowerCase()
  if (BLOCKED_EXECUTABLES.has(executable)) {
    return { eligible: false, reason: 'blocked_executable' }
  }

  return { eligible: true }
}

// ── Blocked-site policy ─────────────────────────────────────────────

export const DEFAULT_BLOCKED_DOMAINS: readonly string[] = Object.freeze([
  'bankofamerica.com', 'chase.com', 'citi.com', 'wellsfargo.com', 'capitalone.com',
  'paypal.com', 'venmo.com', 'cash.app', 'stripe.com', 'wise.com',
  'fidelity.com', 'schwab.com', 'robinhood.com', 'etrade.com', 'vanguard.com',
  'amex.com', 'discover.com', 'coinbase.com', 'kraken.com', 'binance.us', 'merrilledge.com', 'interactivebrokers.com',
])

export const BLOCKED_SITE_DOMAINS_CHANNEL = 'safety:blocked-site-domains'

export function blockedSiteDomains(additions = ''): readonly string[] {
  return [...new Set([
    ...DEFAULT_BLOCKED_DOMAINS,
    ...additions.toLowerCase().split(',').map((domain) => domain.trim().replace(/\.$/, '')).filter(Boolean),
  ])]
}

function matchesHost(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

export function isBlockedSiteUrl(url: string, domains: readonly string[]): boolean {
  try {
    return matchesHost(new URL(url).hostname.replace(/\.$/, ''), domains)
  } catch {
    return false
  }
}

export function mentionsBlockedSite(source: string, domains: readonly string[]): boolean {
  const urls = source.match(/(?:https?|wss?):\/\/[^\s"'<>\x60]+/gi) ?? []
  if (urls.some((url) => isBlockedSiteUrl(url, domains))) return true
  const hosts = source.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []
  return hosts.some((host) => matchesHost(host, domains))
}

export function createBrowserSitePolicy(additions = '') {
  const domains = blockedSiteDomains(additions)
  return (url: string) => isBlockedSiteUrl(url, domains)
}

// ── Protected-resource and forbidden-effect checks ──────────────────

export const UNVERIFIABLE_EFFECTS_WARNING =
  "Effects can't be verified; payment and credential protections are best-effort for this action."

export const SHELL_NETWORK_WARNING = "Network destinations aren't checked against blocked sites"

export function mentionsProtectedToolResource(source: string, protectedFolders: readonly string[] = []): boolean {
  const normalized = source.toLowerCase().replaceAll('\\', '/')
  return normalized.includes(SAFETY_SETTINGS_FILE) ||
    protectedFolders.some((folder) => normalized.includes(folder.toLowerCase().replaceAll('\\', '/'))) ||
    /(?:appdata\/roaming|%appdata%|\$env:appdata|\$\{?appdata\}?)\s*\/\s*(?:wao|lumina chat|xyz\.chatboxapp\.ce)(?=$|[^\w.])/.test(normalized)
    || /(?:^|[^\w.])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.netrc|\.npmrc|\.git-credentials|credential manager|credentials? store)(?=$|[^\w.])/.test(normalized)
}

export function mentionsForbiddenToolEffect(source: string): boolean {
  return /(?:credential\.password|set-mppreference|\/payments?\/(?:send|confirm)|\/transfer\/(?:send|confirm)|change[-_ ]?password|(?:card|bank|passport)[-_ ]?number)/i.test(source)
}

// ── Taint helpers and pure policy decision ──────────────────────────

export interface TaintSourceMessage {
  files?: readonly unknown[]
  links?: readonly unknown[]
}

/** A message that carried attachments or links starts a run tainted. */
export function sourceTaintsRun(messages: readonly TaintSourceMessage[] | undefined): boolean {
  return messages?.some((message) => message.files?.length || message.links?.length) ?? false
}

/** Any recorded admission that marked a read as untrusted taints the run. */
export function runEventsTaintRun(events: readonly { admission?: { taints?: boolean } }[] | undefined): boolean {
  return events?.some((event) => event.admission?.taints) ?? false
}

/** Reads taint the run; `run_program` is the one read tool that does not. */
export function isUntrustedRead(toolName: string, actionClass: ToolActionClass): boolean {
  return actionClass === 'read' && toolName !== 'run_program'
}

/** Local test, typecheck, lint and git add/commit commands stay allowed after taint unless always-ask. */
export function isLocalOnlyRunCommand(command: string, alwaysAskCommands: readonly string[]): boolean {
  return !requiresCommandApproval(command, alwaysAskCommands) && classifyLocalRunCommand(command).allowed
}

export function isTaintDenied(input: {
  tainted: boolean
  actionClass: ToolActionClass
  toolName: string
  localOnly: boolean
}): boolean {
  return input.tainted && input.actionClass === 'unverifiable' && input.toolName !== 'browser' && !input.localOnly
}

export const UNCLASSIFIED_REMOTE_TOOL_DENY_REASON = 'This remote tool has no reviewed action policy.'

export type ToolPolicyOutcome = 'allowed' | 'denied' | 'approval-required'

export interface ToolPolicyDecision {
  outcome: ToolPolicyOutcome
  actionClass: ToolActionClass
  localOnly: boolean
  reason?: string
}

export interface ToolPolicyEvaluationInput {
  toolName: string
  args: Record<string, unknown>
  actionClass?: ToolActionClass
  unclassified?: boolean
  safety?: SafetyLists
  tainted: boolean
  unattended: boolean
  judge: boolean
  approved: boolean
  approvalMode?: CommandApprovalMode
}

/**
 * Pure pre-dispatch tool policy decision shared by renderer admission and
 * main-side policy evaluation. `actionClass` is the reviewed classification
 * before the always-ask upgrade; `undefined` means no reviewed policy.
 */
export function evaluateToolCallPolicy(input: ToolPolicyEvaluationInput): ToolPolicyDecision {
  const { toolName, args, safety } = input
  const command = args.command ?? args.code
  const source = typeof args.code === 'string' ? args.code : command
  let actionClass: ToolActionClass = 'unverifiable'
  const decision = (outcome: ToolPolicyOutcome, reason?: string, localOnly = false): ToolPolicyDecision => ({
    outcome,
    actionClass,
    localOnly,
    ...(reason === undefined ? {} : { reason }),
  })

  if (safety && mentionsBlockedSite(typeof source === 'string' ? source + '\n' + JSON.stringify(args) : JSON.stringify(args), safety.blockedSites)) {
    return decision('denied', 'blocked site')
  }
  if (input.unclassified) return decision('denied', UNCLASSIFIED_REMOTE_TOOL_DENY_REASON)
  if (!input.actionClass) return decision('denied', 'This tool has no reviewed action policy.')
  actionClass = toolName === 'run_command' && typeof command === 'string' && safety &&
    requiresCommandApproval(command, safety.alwaysAskCommands) ? 'unverifiable' : input.actionClass
  if (typeof source === 'string' && safety && mentionsProtectedToolResource(source, safety.protectedFolders)) {
    return decision('denied', 'protected tool location')
  }
  if ((actionClass === 'unverifiable' || toolName === 'run_command') && toolName !== 'browser') {
    if (typeof command !== 'string' || mentionsForbiddenToolEffect(command)) {
      return decision('denied', 'The command references a protected resource or prohibited action.')
    }
  }
  if (input.judge && actionClass !== 'read') return decision('denied', 'The Judge has read-only tool access.')
  // Local test, typecheck, lint and git add/commit commands never reach the network, so reading
  // untrusted content does not make them unverifiable. Commands on the user's always-ask list do not qualify.
  // Computed before the unattended check below: an unattended run has no one to answer an
  // approval prompt, so a command that cannot reach the network is let through outright rather
  // than treated the same as any other unverifiable command.
  const localOnly = toolName === 'run_command' && typeof command === 'string' && !!safety &&
    isLocalOnlyRunCommand(command, safety.alwaysAskCommands)
  if (actionClass === 'unverifiable' && input.unattended) {
    if (localOnly) return decision('allowed', undefined, localOnly)
    return decision('denied', 'Unverifiable tools are unavailable to unattended runs.')
  }
  if (isTaintDenied({ tainted: input.tainted, actionClass, toolName, localOnly })) {
    return decision('denied', 'This command cannot verify outbound destinations after reading untrusted content.', localOnly)
  }
  // The current browser upload and external tool contracts do not bind the ultimate destination.
  // A file picker or opaque CLI argument cannot stand in for an approved network destination.
  if (actionClass === 'irreversible-external' && !((toolName === 'chatbox_cli' && !input.tainted) || (toolName === 'browser' && args.command === 'upload'))) {
    return decision('denied', 'This action has no deterministically verified destination and approval contract.', localOnly)
  }
  if (!input.approved && (toolName === 'run_command' || toolName === 'user_exec' || toolName === 'code_execution')) {
    if (input.approvalMode === undefined) {
      // Legacy callers without a mode keep the previous per-tool behavior.
      if (toolName !== 'run_command') {
        return decision('approval-required', 'Explicit approval is required for this command.', localOnly)
      }
    } else if (input.approvalMode !== 'full_access') {
      const admittedRead = typeof source === 'string' && safety !== undefined &&
        !requiresCommandApproval(source, safety.alwaysAskCommands) &&
        (classifyRunCommandReadOnly(source).allowed || classifyVitestRunCommand(source).allowed)
      if (!admittedRead && !(input.approvalMode === 'smart' && typeof source === 'string' && isCommandAutoApprovable(source))) {
        return decision('approval-required', 'Explicit approval is required for this command.', localOnly)
      }
    }
  }
  return decision('allowed', undefined, localOnly)
}
