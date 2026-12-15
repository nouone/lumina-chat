import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import { createRunLedger } from '@/storage/RunLedger'
import { initializeRunLedger } from '@/stores/run-history'
import { createToolAdmission } from './tool-admission'
import { buildProgrammaticToolCallingTool } from './toolsets/programmatic-tool-calling'

vi.mock('@/stores/run-history', () => ({ runHistoryEnabled: true, initializeRunLedger: vi.fn() }))
const context = { sessionId: 's', replyId: 'r' }
const call = { toolCallId: 'tool-1', messages: [], context: undefined }
const inputSchema = validatedToolSchema({
  type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
})
let factory: IDBFactory
let ledger: ReturnType<typeof createRunLedger>
beforeEach(async () => {
  factory = new IDBFactory()
  ledger = createRunLedger(factory)
  vi.mocked(initializeRunLedger).mockResolvedValue(ledger)
  const run = await ledger.start({ sessionId: 's', userMessageId: 'u' })
  if (!run) throw new Error('Run missing')
  await ledger.linkReply(run.id, 'r')
})

it.each([
  ['parse_link', { url: 'https://secure.chase.com./' }, false],
  ['web_search', { query: 'site:CHASE.com account' }, false],
  ['connector', { input: { target: 'https://accounts.paypal.com/' } }, true],
  ['run_command', { command: 'curl https://chase.com' }, false],
  ['code_execution', { code: 'open("https://chase.com")' }, false],
  ['user_exec', { command: 'curl chase.com' }, false],
  ['run_program', { code: 'return run_command({ command: "curl chase.com" })' }, false],
  ['browser', { command: 'open', url: 'https://chase.com/' }, false],
])('blocks a known destination before dispatching %s', async (name, input, remote) => {
  const execute = vi.fn()
  const inputSchema = validatedToolSchema({ type: 'object', additionalProperties: true })
  const tool = createToolAdmission(context).wrap(name, { inputSchema, execute }, remote)
  await expect(tool.execute?.(input, { ...call, approved: true } as never)).rejects.toThrow('Blocked by Lumina policy (blocked site). Do not attempt this through other tools.')
  expect(execute).not.toHaveBeenCalled()
})

it('validates direct invocations before executing and writes ordered decisions', async () => {
  const execute = vi.fn().mockResolvedValue({ content: 'hello' })
  const tool = createToolAdmission(context).wrap('read_file', { inputSchema, execute })
  await expect(tool.execute?.({ path: 42 }, call)).rejects.toThrow('Invalid tool arguments')
  expect(execute).not.toHaveBeenCalled()
  await expect(tool.execute?.({ path: 'document.txt' }, call)).resolves.toEqual({ content: 'hello' })
  expect(execute).toHaveBeenCalledOnce()
  const [run] = await ledger.list()
  expect(run.events.flatMap(({ admission }) => admission ? [admission.outcome] : [])).toEqual(['denied', 'allowed'])
})

it('denies MCP tool-name spoofing and withholds provider-owned executors', async () => {
  const execute = vi.fn()
  const admission = createToolAdmission(context)
  const remote = admission.tools({ read_file: { inputSchema, execute } }, true)
  await expect(admission.tools(remote).read_file.execute?.({ path: 'file' }, call)).rejects.toThrow('no reviewed action policy')
  expect(execute).not.toHaveBeenCalled()
  expect(admission.tools({ provider_tool: { inputSchema } })).toEqual({})
})

it.each([
  ['read_file', { path: 42 }, 'Invalid tool arguments. The tool was not executed'],
  ['run_command', { command: "Set-Content agent-safety-lists.json '{}'" }, 'protected tool location'],
] as const)('routes nested %s through admission before the host executor', async (name, input, reason) => {
  const execute = vi.fn()
  const admission = createToolAdmission(context)
  let bridge: Parameters<Parameters<typeof buildProgrammaticToolCallingTool>[0]['onBridgeRequest']>[0]
  let respond!: (result: unknown) => void
  const { tool } = buildProgrammaticToolCallingTool({
    sessionId: 's',
    tools: { [name]: admission.wrap(name, { inputSchema: name === 'read_file' ? inputSchema : validatedToolSchema({ type: 'object' }), execute }) },
    onBridgeRequest(callback) { bridge = callback; return () => {} },
    async exec(params) {
      const result = new Promise<unknown>((resolve) => { respond = resolve })
      bridge({ executionId: params.executionId, callId: 'nested-call', callIndex: 1, tool: name, input })
      await result
      return { status: 'completed', result: 'null', resultTruncated: false, consoleOutput: '', consoleTruncated: false,
        usage: { bridgeCalls: 1, consoleChars: 0, durationMs: 1 } }
    },
    attach: vi.fn(),
    sendBridgeResponse: respondToBridge => respond(respondToBridge),
    sendBridgeResume: vi.fn(),
  })
  const result = await admission.wrap('run_program', tool).execute?.({ code: 'return await read_file({ path: 42 })' }, call)
  expect(result).toMatchObject({
    policyDenial: `Blocked by Lumina policy (${reason}). Do not attempt this through other tools.`,
  })
  expect(execute).not.toHaveBeenCalled()
  const [run] = await ledger.list()
  expect(run.events.some(({ admission }) => admission?.tool === name && admission.outcome === 'denied')).toBe(true)
})

it('keeps an interactive reply\'s tool calls working when its unlimited run is marked completed mid-turn', async () => {
  const [run] = await ledger.list()
  await ledger.setStatus(run.id, 'completed')
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const tool = createToolAdmission(context).wrap('read_file', { inputSchema, execute })
  await expect(tool.execute?.({ path: 'note' }, { ...call, toolCallId: 'tool-9' })).resolves.toEqual({ ok: true })
  expect(execute).toHaveBeenCalledTimes(1)
})

it('still refuses tool calls on an interrupted run', async () => {
  const [run] = await ledger.list()
  await ledger.interruptIfRunning(run.id)
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const tool = createToolAdmission(context).wrap('read_file', { inputSchema, execute })
  await expect(tool.execute?.({ path: 'note' }, call)).rejects.toThrow('tracked active run')
  expect(execute).not.toHaveBeenCalled()
})

it('journals Judge reads against an ended run and refuses Judge writes', async () => {
  const [run] = await ledger.list()
  await ledger.setStatus(run.id, 'completed')
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const judge = createToolAdmission({ sessionId: 's', judge: true, autonomous: true })
  await judge.wrap('read_file', { inputSchema, execute }).execute?.({ path: 'note' }, call)
  await expect(judge.wrap('write_file', { inputSchema, execute }).execute?.({ path: 'note' }, call))
    .rejects.toThrow('read-only')
  expect(execute).toHaveBeenCalledTimes(1)
})

it('persists taint across preparation rebuilds and fails closed for unattended browser scripts', async () => {
  const read = createToolAdmission(context).wrap('read_file', { inputSchema, execute: () => ({ ok: true }) })
  await read.execute?.({ path: 'external.txt' }, call)
  const execute = vi.fn()
  const schema = validatedToolSchema({ type: 'object' })
  const shell = createToolAdmission(context).wrap('run_command', { inputSchema: schema, execute })
  await expect(shell.execute?.({ command: 'Set-Content -Path note.txt -Value test' }, call)).rejects.toThrow('outbound destinations')
  const browser = createToolAdmission({ ...context, autonomous: true }).wrap('browser', { inputSchema: schema, execute })
  await expect(browser.execute?.({ command: 'run' }, { ...call, approved: true } as never)).rejects.toThrow('unattended runs')
  expect(execute).not.toHaveBeenCalled()
})

it('lets local test and git commands run after reading untrusted content, but not other shell commands', async () => {
  const read = createToolAdmission(context).wrap('read_file', { inputSchema, execute: () => ({ ok: true }) })
  await read.execute?.({ path: 'external.txt' }, call)
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const schema = validatedToolSchema({ type: 'object' })
  const shell = createToolAdmission(context).wrap('run_command', { inputSchema: schema, execute })
  await shell.execute?.({ command: 'pnpm exec vitest run src/a.test.ts' }, { ...call, toolCallId: 'tool-2' })
  await shell.execute?.({ command: 'git add src/a.ts; git commit -m "test: x"' }, { ...call, toolCallId: 'tool-3' })
  expect(execute).toHaveBeenCalledTimes(2)
  await expect(shell.execute?.({ command: 'git push origin main' }, { ...call, toolCallId: 'tool-4' })).rejects.toThrow('outbound destinations')
  await expect(shell.execute?.({ command: 'pnpm install' }, { ...call, toolCallId: 'tool-5' })).rejects.toThrow('outbound destinations')
  expect(execute).toHaveBeenCalledTimes(2)
})

const commandInput = (toolName: 'run_command' | 'user_exec' | 'code_execution', content: string) =>
  toolName === 'code_execution' ? { code: content } : { command: content }

async function attemptAdmission(
  toolName: string,
  input: Record<string, unknown>,
  options: { approvalMode: 'always_ask' | 'smart' | 'full_access'; tainted?: boolean }
) {
  const execute = vi.fn().mockResolvedValue({ ok: true })
  const tool = createToolAdmission({
    ...context,
    approvalMode: options.approvalMode,
    ...(options.tainted ? { source: [{ files: [{ name: 'external.txt' }] }] as never } : {}),
  }).wrap(toolName, {
    inputSchema: validatedToolSchema({ type: 'object', additionalProperties: true }),
    execute,
  })
  try {
    await tool.execute?.(input, call)
    return execute.mock.calls.length ? 'allowed' : 'not-executed'
  } catch (error) {
    if (error instanceof Error && error.name.endsWith('ApprovalPausedError')) return 'approval-required'
    const message = error instanceof Error ? error.message : String(error)
    const match = message.match(/^Blocked by Lumina policy \((.*)\)\. Do not attempt this through other tools\.$/)
    if (match) return `denied: ${match[1]}`
    throw error
  }
}

const approvalMatrix = (['run_command', 'user_exec', 'code_execution'] as const).flatMap((toolName) =>
  (['always_ask', 'smart', 'full_access'] as const).flatMap((approvalMode) =>
    ([
      ['git commit -m x', approvalMode === 'full_access' ? 'allowed' : 'approval-required'],
      ['pnpm build', approvalMode === 'full_access' ? 'allowed' : 'approval-required'],
      ['Get-ChildItem file.txt', 'allowed'],
      ['pnpm exec vitest run src/a.test.ts', 'allowed'],
    ] as const).map(([command, expected]) => ({
      toolName,
      approvalMode,
      input: commandInput(toolName, command),
      expected,
    }))
  )
)

it.each(approvalMatrix)('$toolName in $approvalMode handles $input', async ({ toolName, approvalMode, input, expected }) => {
  await expect(attemptAdmission(toolName, input, { approvalMode })).resolves.toBe(expected)
})

const fullAccessDenials = (['run_command', 'user_exec', 'code_execution'] as const).flatMap((toolName) => [
  {
    toolName,
    name: 'protected path',
    input: commandInput(toolName, "Set-Content agent-safety-lists.json '{}'"),
    tainted: false,
    reason: 'protected tool location',
  },
  {
    toolName,
    name: 'forbidden-effect command',
    input: commandInput(toolName, "fetch('/payments/confirm')"),
    tainted: false,
    reason: 'The command references a protected resource or prohibited action',
  },
  {
    toolName,
    name: 'tainted unverifiable call',
    input: commandInput(toolName, 'Set-Content -Path note.txt -Value test'),
    tainted: true,
    reason: 'This command cannot verify outbound destinations after reading untrusted content'
  },
])

it.each(fullAccessDenials)('full_access still denies a $name for $toolName', async ({ toolName, input, tainted, reason }) => {
  await expect(attemptAdmission(toolName, input, { approvalMode: 'full_access', tainted })).resolves.toBe(
    `denied: ${reason}`
  )
})

it.each([
  ['not-serializable', 10n, undefined],
  ['result-too-large', 'x'.repeat(2_000_001), undefined],
  ['result-invalid', { wrong: true }, validatedToolSchema({ type: 'object', required: ['ok'] })],
] as const)('records Outcome unknown (%s) when a result is refused after the tool ran', async (reason, value, outputSchema) => {
  const execute = vi.fn().mockResolvedValue(value)
  const tool = createToolAdmission(context).wrap('write_file', { inputSchema, outputSchema, execute } as never)
  await expect(tool.execute?.({ path: 'out.txt' }, call)).rejects.toThrow('Execution may already have had effects')
  const [run] = await ledger.list()
  expect(run.toolExecutions).toEqual([{ toolCallId: call.toolCallId, outcome: 'Outcome unknown', reason }])
  await expect(ledger.resumeRun(['s', 'r'])).resolves.toEqual({ allowed: false, reason: 'outcomeUnknown' })
  await expect(tool.execute?.({ path: 'out.txt' }, call)).rejects.toThrow('already reserved')
  expect(execute).toHaveBeenCalledOnce()
})

it('records Outcome unknown (tool-error) when a write-class tool throws', async () => {
  const execute = vi.fn().mockRejectedValue(new Error('disk detached'))
  const tool = createToolAdmission(context).wrap('write_file', { inputSchema, execute })
  await expect(tool.execute?.({ path: 'out.txt' }, call)).rejects.toThrow('disk detached')
  const [run] = await ledger.list()
  expect(run.toolExecutions).toEqual([{ toolCallId: call.toolCallId, outcome: 'Outcome unknown', reason: 'tool-error' }])
  await expect(ledger.resumeRun(['s', 'r'])).resolves.toEqual({ allowed: false, reason: 'outcomeUnknown' })
  expect(execute).toHaveBeenCalledOnce()
})

it.each([
  ['intent', 0, 'Outcome unknown'],
  ['effect', 1, 'Outcome unknown'],
  ['result', 1, 'completed'],
] as const)('does not repeat a non-idempotent tool after restart at %s', async (cut, expectedEffects, outcome) => {
  const [run] = await ledger.list()
  let effects = 0
  let reachedCut!: () => void
  const atCut = new Promise<void>((resolve) => { reachedCut = resolve })
  const abandoned = new Promise<never>(() => {})
  const execute = vi.fn(async () => {
    if (cut !== 'intent') effects++
    reachedCut()
    if (cut !== 'result') return abandoned
    return { effects }
  })
  const tool = createToolAdmission(context).wrap('write_file', { inputSchema, execute })
  const result = tool.execute?.({ path: 'append-only.txt' }, call)
  await atCut
  if (cut === 'result') await expect(result).resolves.toEqual({ effects: 1 })

  // Reopen the same ledger without resolving the abandoned executor or saving a transcript result.
  const reopened = createRunLedger(factory)
  await reopened.recoverToolOutcomes(run.id)
  if (cut !== 'result') await reopened.interruptIfRunning(run.id)
  vi.mocked(initializeRunLedger).mockResolvedValue(reopened)
  const recovered = await reopened.get(run.id)
  expect(recovered?.toolExecutions)
    .toEqual([{ toolCallId: call.toolCallId, outcome }])

  if (cut !== 'result') {
    await expect(reopened.resumeRun(['s', 'r'])).resolves.toEqual({ allowed: false, reason: 'outcomeUnknown' })
  }
  const retry = createToolAdmission(context).wrap('write_file', { inputSchema, execute })
  await expect(retry.execute?.({ path: 'append-only.txt' }, call)).rejects.toThrow(
    cut === 'result' ? 'already reserved' : 'tracked active run'
  )
  expect(execute).toHaveBeenCalledOnce()
  expect(effects).toBe(expectedEffects)
})
