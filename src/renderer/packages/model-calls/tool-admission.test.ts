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
let ledger: ReturnType<typeof createRunLedger>
beforeEach(async () => {
  ledger = createRunLedger(new IDBFactory())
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
