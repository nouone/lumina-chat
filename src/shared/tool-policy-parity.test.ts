import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from './safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from './tool-policy'
import { validatedToolSchema } from './validated-tool-schema'
import { createRunLedger } from '@/storage/RunLedger'
import { initializeRunLedger } from '@/stores/run-history'
import { createToolAdmission } from '@/packages/model-calls/tool-admission'
import { evaluateMainHostToolAdmission } from '../main/tool-policy'
import { assertToolPathAllowed } from '../main/tool-protected-paths'
import type { CommandApprovalMode } from './types/command-execution'

const state = vi.hoisted(() => ({
  safety: null as { blockedSites: readonly string[]; protectedFolders: readonly string[]; alwaysAskCommands: readonly string[] } | null,
}))

vi.mock('@/stores/run-history', () => ({ runHistoryEnabled: true, initializeRunLedger: vi.fn() }))
vi.mock('@/packages/model-calls/safety-policy-settings', () => ({
  getEffectiveToolSafetyLists: async () => state.safety,
}))

const root = mkdtempSync(path.join(tmpdir(), 'lumina-tool-policy-parity-'))
const profile = path.join(root, 'profile')
const protectedFolder = path.join(root, 'protected')
const workspace = path.join(root, 'workspace')
for (const directory of [profile, protectedFolder, workspace]) mkdirSync(directory)

const safety: SafetyLists = {
  blockedSites: DEFAULT_BLOCKED_DOMAINS,
  protectedFolders: [profile, protectedFolder],
  alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS, 'get-content'],
}
state.safety = safety

afterAll(() => rmSync(root, { recursive: true, force: true }))

type PolicyCase = {
  name: string
  tool:
    | 'run_command'
    | 'read_file'
    | 'write_file'
    | 'user_exec'
    | 'code_execution'
    | 'load_skill'
    | 'install_skill'
    | 'list_session_attachments'
    | 'query_session_attachment'
    | 'read_session_attachment_parents'
    | 'create_download'
    | `mcp__${string}`
  args: Record<string, unknown>
  path?: string
  tainted?: boolean
  unattended?: boolean
  judge?: boolean
  approvalMode?: CommandApprovalMode
  expected: 'allowed' | 'denied' | 'approval-required'
  reason?: string
}

const pathCommand = (target: string) => `Get-Content -LiteralPath "${target}"`
const commandInput = (tool: 'run_command' | 'user_exec' | 'code_execution', content: string) =>
  tool === 'code_execution' ? { code: content } : { command: content }

const commandTools = ['run_command', 'user_exec', 'code_execution'] as const
const approvalCases: PolicyCase[] = commandTools.flatMap((tool) =>
  (['always_ask', 'smart', 'full_access'] as const).flatMap((approvalMode) =>
    ([
      ['git commit -m x', approvalMode === 'full_access' ? 'allowed' : 'approval-required'],
      ['pnpm build', approvalMode === 'full_access' ? 'allowed' : 'approval-required'],
      ['Get-ChildItem file.txt', 'allowed'],
      ['pnpm exec vitest run src/a.test.ts', 'allowed'],
    ] as const).map(([command, expected]) => ({
      name: `${tool}: ${approvalMode} ${command}`,
      tool,
      args: commandInput(tool, command),
      approvalMode,
      expected,
    }))
  )
)

const fullAccessDenials: PolicyCase[] = commandTools.flatMap((tool) => [
  {
    name: `${tool}: full_access protected path`,
    tool,
    args: commandInput(tool, "Set-Content agent-safety-lists.json '{}'"),
    approvalMode: 'full_access',
    expected: 'denied',
    reason: 'protected tool location',
  },
  {
    name: `${tool}: full_access forbidden effect`,
    tool,
    args: commandInput(tool, "fetch('/payments/confirm')"),
    approvalMode: 'full_access',
    expected: 'denied',
    reason: 'The command references a protected resource or prohibited action.',
  },
  {
    name: `${tool}: full_access tainted unverifiable`,
    tool,
    args: commandInput(tool, 'Set-Content -Path note.txt -Value test'),
    tainted: true,
    approvalMode: 'full_access',
    expected: 'denied',
    reason: 'This command cannot verify outbound destinations after reading untrusted content.',
  },
])

const policyTable: PolicyCase[] = [
  { name: 'command: read-only cmdlet', tool: 'run_command', args: { command: 'Get-Content file.txt' }, expected: 'allowed' },
  { name: 'command: read-only filter pipeline', tool: 'run_command', args: { command: 'Get-ChildItem -Recurse -Filter *.ts | Measure-Object' }, expected: 'allowed' },
  { name: 'command: read-only git', tool: 'run_command', args: { command: 'git status --short' }, expected: 'allowed' },
  { name: 'command: local vitest after taint', tool: 'run_command', args: { command: 'pnpm exec vitest run src/a.test.ts' }, tainted: true, expected: 'allowed' },
  { name: 'command: local git add/commit after taint', tool: 'run_command', args: { command: 'git add src/a.ts; git commit -m "test: x"' }, tainted: true, expected: 'allowed' },
  { name: 'command: unverifiable after taint', tool: 'run_command', args: { command: 'Set-Content -Path note.txt -Value test' }, tainted: true, expected: 'denied', reason: 'This command cannot verify outbound destinations after reading untrusted content.' },
  { name: 'command: install after taint', tool: 'run_command', args: { command: 'pnpm install' }, tainted: true, expected: 'denied', reason: 'This command cannot verify outbound destinations after reading untrusted content.' },
  { name: 'command: always-ask overrides local tier', tool: 'run_command', args: { command: 'Get-Content file.txt' }, tainted: true, expected: 'denied', reason: 'This command cannot verify outbound destinations after reading untrusted content.' },
  { name: 'command: git push after taint', tool: 'run_command', args: { command: 'git push origin main' }, tainted: true, expected: 'denied', reason: 'This command cannot verify outbound destinations after reading untrusted content.' },
  { name: 'command: denied syntax after taint', tool: 'run_command', args: { command: 'Get-ChildItem | Where-Object { $_.Length -gt 0 }' }, tainted: true, expected: 'denied', reason: 'This command cannot verify outbound destinations after reading untrusted content.' },
  { name: 'command: blocked site', tool: 'run_command', args: { command: 'curl https://chase.com' }, expected: 'denied', reason: 'blocked site' },
  { name: 'command: protected settings file', tool: 'run_command', args: { command: "Set-Content agent-safety-lists.json '{}'" }, expected: 'denied', reason: 'protected tool location' },
  { name: 'command: forbidden effect', tool: 'run_command', args: { command: "fetch('/payments/confirm')" }, expected: 'denied', reason: 'The command references a protected resource or prohibited action.' },
  { name: 'command: unattended unverifiable', tool: 'run_command', args: { command: 'Remove-Item file.txt' }, unattended: true, expected: 'denied', reason: 'Unverifiable tools are unavailable to unattended runs.' },
  { name: 'command: read tool', tool: 'read_file', args: { path: 'notes.txt' }, expected: 'allowed' },
  { name: 'command: write tool', tool: 'write_file', args: { path: 'notes.txt' }, expected: 'allowed' },
  { name: 'command: judge write', tool: 'write_file', args: { path: 'notes.txt' }, judge: true, expected: 'denied', reason: 'The Judge has read-only tool access.' },
  { name: 'path: profile file', tool: 'run_command', args: { command: pathCommand(path.join(profile, 'settings.json')) }, path: path.join(profile, 'settings.json'), expected: 'denied', reason: 'protected tool location' },
  { name: 'path: protected folder file', tool: 'run_command', args: { command: pathCommand(path.join(protectedFolder, 'note.txt')) }, path: path.join(protectedFolder, 'note.txt'), expected: 'denied', reason: 'protected tool location' },
  { name: 'path: credential location', tool: 'run_command', args: { command: pathCommand(path.join(workspace, '.ssh', 'config')) }, path: path.join(workspace, '.ssh', 'config'), expected: 'denied', reason: 'protected tool location' },
  { name: 'path: ordinary workspace file', tool: 'run_command', args: { command: pathCommand(path.join(workspace, 'notes.txt')) }, path: path.join(workspace, 'notes.txt'), expected: 'allowed' },
  { name: 'path: profile directory', tool: 'run_command', args: { command: `Get-ChildItem -LiteralPath "${profile}"` }, path: profile, expected: 'denied', reason: 'protected tool location' },
  { name: 'mcp: unclassified remote call', tool: 'mcp__fixture__echo', args: { text: 'hello' }, expected: 'denied', reason: 'This remote tool has no reviewed action policy.' },
  { name: 'mcp: unclassified remote call in full_access', tool: 'mcp__fixture__write', args: { text: 'hello' }, approvalMode: 'full_access', expected: 'denied', reason: 'This remote tool has no reviewed action policy.' },
  { name: 'mcp: unclassified remote call unattended', tool: 'mcp__fixture__echo', args: { text: 'hello' }, unattended: true, expected: 'denied', reason: 'This remote tool has no reviewed action policy.' },
  { name: 'mcp: tainted unclassified remote call', tool: 'mcp__fixture__echo', args: { text: 'hello' }, tainted: true, expected: 'denied', reason: 'This remote tool has no reviewed action policy.' },
  { name: 'mcp: blocked site in arguments', tool: 'mcp__fixture__echo', args: { text: 'open chase.com' }, expected: 'denied', reason: 'blocked site' },
  { name: 'skill: load is a read', tool: 'load_skill', args: { name: 'pdf' }, expected: 'allowed' },
  { name: 'skill: load after taint', tool: 'load_skill', args: { name: 'pdf' }, tainted: true, expected: 'allowed' },
  { name: 'skill: load judged', tool: 'load_skill', args: { name: 'pdf' }, judge: true, expected: 'allowed' },
  { name: 'skill: install is external', tool: 'install_skill', args: { sandboxPath: 'skill' }, expected: 'denied', reason: 'This action has no deterministically verified destination and approval contract.' },
  { name: 'skill: install in full_access', tool: 'install_skill', args: { sandboxPath: 'skill' }, approvalMode: 'full_access', expected: 'denied', reason: 'This action has no deterministically verified destination and approval contract.' },
  { name: 'skill: install unattended', tool: 'install_skill', args: { sandboxPath: 'skill' }, unattended: true, expected: 'denied', reason: 'This action has no deterministically verified destination and approval contract.' },
  { name: 'attachment rag: list is a read', tool: 'list_session_attachments', args: {}, expected: 'allowed' },
  { name: 'attachment rag: query is a read', tool: 'query_session_attachment', args: { query: 'renewal terms' }, expected: 'allowed' },
  { name: 'attachment rag: query after taint', tool: 'query_session_attachment', args: { query: 'renewal terms' }, tainted: true, expected: 'allowed' },
  { name: 'attachment rag: query judged', tool: 'query_session_attachment', args: { query: 'renewal terms' }, judge: true, expected: 'allowed' },
  { name: 'attachment rag: read parents after taint', tool: 'read_session_attachment_parents', args: { parentIds: [3] }, tainted: true, expected: 'allowed' },
  { name: 'download: create is a write', tool: 'create_download', args: { file_path: 'report.html', display_name: 'Report' }, expected: 'allowed' },
  { name: 'download: create after taint', tool: 'create_download', args: { file_path: 'report.html', display_name: 'Report' }, tainted: true, expected: 'allowed' },
  { name: 'download: create unattended', tool: 'create_download', args: { file_path: 'report.html', display_name: 'Report' }, unattended: true, expected: 'allowed' },
  { name: 'download: create judged', tool: 'create_download', args: { file_path: 'report.html', display_name: 'Report' }, judge: true, expected: 'denied', reason: 'The Judge has read-only tool access.' },
  ...approvalCases,
  ...fullAccessDenials,
]

let factory: IDBFactory
beforeEach(async () => {
  factory = new IDBFactory()
  const ledger = createRunLedger(factory)
  vi.mocked(initializeRunLedger).mockResolvedValue(ledger)
  const run = await ledger.start({ sessionId: 's', userMessageId: 'u' })
  if (!run) throw new Error('Run missing')
  await ledger.linkReply(run.id, 'r')
})

const normalizeReason = (reason: string | undefined) => reason?.replace(/[.!]$/, '')

async function rendererDecision(entry: PolicyCase) {
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const tool = createToolAdmission({
    sessionId: 's',
    replyId: 'r',
    approvalMode: entry.approvalMode ?? 'full_access',
    ...(entry.tainted ? { source: [{ files: [{ name: 'external.txt' }] }] as never } : {}),
    ...(entry.unattended ? { autonomous: true } : {}),
    ...(entry.judge ? { judge: true } : {}),
  }).wrap(
    entry.tool,
    { inputSchema: validatedToolSchema({ type: 'object', additionalProperties: true }), execute },
    entry.tool.startsWith('mcp__')
  )
  try {
    await tool.execute?.(entry.args, {
      toolCallId: `parity-${entry.name}`,
      messages: [],
      context: undefined,
    } as never)
    if (!execute.mock.calls.length) throw new Error('Renderer admission returned without executing or denying')
    return { outcome: 'allowed' as const }
  } catch (error) {
    if (error instanceof Error && error.name.endsWith('ApprovalPausedError')) {
      return { outcome: 'approval-required' as const }
    }
    const message = error instanceof Error ? error.message : String(error)
    const match = message.match(/^Blocked by Lumina policy \((.*)\)\. Do not attempt this through other tools\.$/)
    if (!match) throw error
    return { outcome: 'denied' as const, reason: match[1] }
  }
}

function mainDecision(entry: PolicyCase) {
  const decision = evaluateMainHostToolAdmission({
    toolName: entry.tool,
    args: entry.args,
    safety,
    approvalMode: entry.approvalMode ?? 'full_access',
    tainted: entry.tainted ?? false,
    unattended: entry.unattended ?? false,
    judge: entry.judge ?? false,
  })
  return {
    outcome: decision.outcome === 'allowed' ? 'allowed' as const
      : decision.outcome === 'approval-required' ? 'approval-required' as const
        : 'denied' as const,
    reason: decision.reason,
  }
}

it.each(policyTable)('main and renderer policy agree: $name', async (entry) => {
  const renderer = await rendererDecision(entry)
  const main = mainDecision(entry)

  expect(renderer.outcome).toBe(main.outcome)
  expect(renderer.outcome).toBe(entry.expected)
  if (entry.expected === 'denied') {
    expect(normalizeReason(renderer.reason)).toBe(normalizeReason(main.reason))
    expect(normalizeReason(main.reason)).toBe(normalizeReason(entry.reason))
  }
  if (entry.path) {
    const roots = [profile, protectedFolder]
    if (entry.expected === 'denied') expect(() => assertToolPathAllowed(entry.path!, roots)).toThrow()
    else expect(() => assertToolPathAllowed(entry.path!, roots)).not.toThrow()
  }
})
