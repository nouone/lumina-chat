import type { PtcBridgeRequest, PtcExecOutcome, PtcExecParams } from '@shared/ptc/protocol'
import { jsonSchema, type ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { buildProgrammaticToolCallingTool, PTC_TOOL_SELECTION_INSTRUCTIONS } from './programmatic-tool-calling'
import { getPtcProgress } from './ptc-progress'

type BridgeCallback = (request: PtcBridgeRequest) => void

const testInputSchema = jsonSchema({ type: 'object' })

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function stubTool(content = 'stub result'): ToolSet[string] {
  return {
    description: 'test stub',
    inputSchema: testInputSchema,
    execute: (async () => ({ content })) as ToolSet[string]['execute'],
  }
}

interface Harness {
  execute: (
    input: unknown,
    options: { toolCallId: string; abortSignal?: AbortSignal; approved?: boolean }
  ) => Promise<unknown>
  bridgeResponses: Array<{ callId: string; response: Record<string, unknown> }>
  bridgeResumes: Array<{ callId: string; response: Record<string, unknown> }>
  execCalls: PtcExecParams[]
  attachCalls: Array<{ executionId: string }>
  getBridgeCallback: () => BridgeCallback | null
}

function buildHarness(options: {
  onExec: (
    params: PtcExecParams,
    helpers: { fireRequest: (request: Omit<PtcBridgeRequest, 'executionId' | 'callId'> & { callId?: string }) => void }
  ) => Promise<PtcExecOutcome>
  tools?: Partial<Record<PtcBridgeRequest['tool'], ToolSet[string]>>
  onAttach?: (params: { executionId: string }) => Promise<PtcExecOutcome>
}): Harness {
  let bridgeCallback: BridgeCallback | null = null
  const bridgeResponses: Harness['bridgeResponses'] = []
  const bridgeResumes: Harness['bridgeResumes'] = []
  const execCalls: PtcExecParams[] = []
  const attachCalls: Harness['attachCalls'] = []

  const { tool } = buildProgrammaticToolCallingTool({
    sessionId: 'session-1',
    tools: options.tools ?? { read_file: stubTool(), search_files: stubTool(), run_command: stubTool() },
    exec: (params) => {
      execCalls.push(params)
      const fireRequest = (request: { callId?: string } & Omit<PtcBridgeRequest, 'executionId' | 'callId'>) => {
        if (!bridgeCallback) throw new Error('no bridge listener registered')
        bridgeCallback({
          executionId: params.executionId,
          callId: request.callId ?? `${params.executionId}#${request.callIndex}`,
          callIndex: request.callIndex,
          tool: request.tool,
          input: request.input,
        })
      }
      return options.onExec(params, { fireRequest })
    },
    attach: (params) => {
      attachCalls.push(params)
      return options.onAttach
        ? options.onAttach(params)
        : Promise.resolve<PtcExecOutcome>({
            status: 'completed',
            result: '"resumed"',
            resultTruncated: false,
            consoleOutput: '',
            consoleTruncated: false,
            usage: { bridgeCalls: 1, consoleChars: 0, durationMs: 5 },
          })
    },
    cancel: async () => ({ cancelled: true }),
    onBridgeRequest: (callback) => {
      bridgeCallback = callback
      return () => {
        bridgeCallback = null
      }
    },
    sendBridgeResponse: (message) => {
      bridgeResponses.push(message)
    },
    sendBridgeResume: (message) => {
      bridgeResumes.push(message)
    },
  })

  return {
    execute: (input, toolOptions) =>
      tool.execute!(input, toolOptions as Parameters<NonNullable<ToolSet[string]['execute']>>[1]),
    bridgeResponses,
    bridgeResumes,
    execCalls,
    attachCalls,
    getBridgeCallback: () => bridgeCallback,
  }
}

describe('buildProgrammaticToolCallingTool', () => {
  it('routes in-program calls through the standalone tool executes and keeps intermediates out of the result', async () => {
    const searchContents: string[] = []
    const searchFilesTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (input: unknown) => {
        const content = `search result for ${String((input as { query?: string }).query)}`
        searchContents.push(content)
        return { content }
      }) as unknown as ToolSet[string]['execute'],
    }
    const harness = buildHarness({
      tools: { read_file: stubTool(), search_files: searchFilesTool, run_command: stubTool() },
      onExec: async (_params, { fireRequest }) => {
        fireRequest({ callIndex: 0, tool: 'search_files', input: { path: '.', query: 'alpha' } })
        await tick()
        return {
          status: 'completed',
          result: '["alpha"]',
          resultTruncated: false,
          consoleOutput: '[console.log] step done',
          consoleTruncated: false,
          usage: { bridgeCalls: 1, consoleChars: 20, durationMs: 12 },
          logPath: 'H:/logs/ptc.log',
        }
      },
    })

    const result = (await harness.execute(
      { code: 'const a = await search_files({path:".",query:"alpha"}); return a' },
      { toolCallId: 'call-outer-1' }
    )) as Record<string, unknown>

    expect(result.status).toBe('completed')
    expect(result.result).toBe('["alpha"]')
    expect(searchContents).toEqual(['search result for alpha'])
    // Intermediate tool content must not appear in the model-facing result.
    expect(JSON.stringify(result)).not.toContain('search result for')
    expect(harness.getBridgeCallback()).toBeNull()
    expect(harness.execCalls[0].toolCallId).toBe('call-outer-1')
    expect(harness.execCalls[0].sessionId).toBe('session-1')
  })

  it('bridges each call with a synthetic tool-call id so inner tools can cache and approve independently', async () => {
    const capturedOptions: Array<Record<string, unknown>> = []
    const runCommandTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (_input: unknown, callOptions: Record<string, unknown>) => {
        capturedOptions.push(callOptions)
        return { success: true, exitCode: 0 }
      }) as unknown as ToolSet[string]['execute'],
    }
    const harness = buildHarness({
      tools: { read_file: stubTool(), search_files: stubTool(), run_command: runCommandTool },
      onExec: async (_params, { fireRequest }) => {
        fireRequest({ callIndex: 0, tool: 'run_command', input: { command: 'npm test' } })
        await tick()
        return {
          status: 'completed',
          result: '"pass"',
          resultTruncated: false,
          consoleOutput: '',
          consoleTruncated: false,
          usage: { bridgeCalls: 1, consoleChars: 0, durationMs: 5 },
        }
      },
    })
    await harness.execute({ code: 'await run_command({command:"npm test"})' }, { toolCallId: 'call-outer-9' })
    expect(capturedOptions).toHaveLength(1)
    expect(String(capturedOptions[0].toolCallId)).toContain('#ptc-0')
  })

  it('reports bridge responses with ok/error and pause payloads including the call id', async () => {
    const shouldFail = true
    const readFileTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async () => {
        if (shouldFail) throw new Error('File not found: x.txt')
        return { content: 'ok' }
      }) as unknown as ToolSet[string]['execute'],
    }
    const harness = buildHarness({
      tools: { read_file: readFileTool, search_files: stubTool(), run_command: stubTool() },
      onExec: async (_params, { fireRequest }) => {
        fireRequest({ callIndex: 0, tool: 'read_file', input: { file_path: 'x.txt' } })
        await tick()
        return {
          status: 'completed',
          result: '"done"',
          resultTruncated: false,
          consoleOutput: '',
          consoleTruncated: false,
          usage: { bridgeCalls: 1, consoleChars: 0, durationMs: 1 },
        }
      },
    })
    await harness.execute(
      { code: 'try { await read_file({file_path:"x.txt"}) } catch {}' },
      { toolCallId: 'call-outer-5' }
    )
    expect(harness.bridgeResponses).toHaveLength(1)
    expect(harness.bridgeResponses[0].response.ok).toBe(false)
    expect(String(harness.bridgeResponses[0].response.error)).toContain('File not found')
    expect(harness.bridgeResponses[0].response.paused).toBeUndefined()
  })

  it('pauses on an inner approval, then resumes the same execution without replaying completed calls', async () => {
    const readFileExecutions: string[] = []
    const runCommandExecutions: Array<Record<string, unknown>> = []
    const readFileTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (input: unknown) => {
        readFileExecutions.push(String((input as { file_path?: string }).file_path))
        return { content: 'first-ok' }
      }) as unknown as ToolSet[string]['execute'],
    }
    const runCommandTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (_input: unknown, callOptions: Record<string, unknown>) => {
        runCommandExecutions.push(callOptions)
        return { stdout: 'pushed' }
      }) as unknown as ToolSet[string]['execute'],
    }

    const pausedOutcome: PtcExecOutcome = {
      status: 'paused',
      paused: {
        name: 'UserExecApprovalPausedError',
        callId: 'ptc-call-outer-2-xyz#1',
        callIndex: 1,
        tool: 'run_command',
        inputJson: '{"command":"git push"}',
        command: 'git push',
        workdir: 'H:/project',
      },
      consoleOutput: '',
      consoleTruncated: false,
      usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 3 },
    }

    let phase = 0
    const harness = buildHarness({
      tools: { read_file: readFileTool, search_files: stubTool(), run_command: runCommandTool },
      onExec: async (params, { fireRequest }) => {
        phase += 1
        if (phase === 1) {
          // The program runs call 0, then parks at call 1 on an approval pause.
          fireRequest({ callIndex: 0, tool: 'read_file', input: { file_path: 'a.txt' } })
          await tick()
          return pausedOutcome
        }
        return pausedOutcome
      },
      onAttach: async () => ({
        status: 'completed',
        result: '["first-ok","pushed"]',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 2, consoleChars: 0, durationMs: 9 },
      }),
    })

    // Phase 1: rejects with the OUTER tool-call id so generation pauses this part.
    await expect(
      harness.execute(
        {
          code: 'const a = await read_file({file_path:"a.txt"}); const b = await run_command({command:"git push"}); return [a,b]',
        },
        { toolCallId: 'call-outer-2' }
      )
    ).rejects.toMatchObject({
      name: 'UserExecApprovalPausedError',
      toolCallId: 'call-outer-2',
      command: 'git push',
      workdir: 'H:/project',
    })
    expect(readFileExecutions).toEqual(['a.txt'])
    expect(runCommandExecutions).toHaveLength(0)

    // Phase 2 (resume): the approved call runs exactly once, its result is
    // delivered into the parked worker, and the attached execution completes.
    const resumed = (await harness.execute(
      {
        code: 'const a = await read_file({file_path:"a.txt"}); const b = await run_command({command:"git push"}); return [a,b]',
      },
      { toolCallId: 'call-outer-2', approved: true }
    )) as Record<string, unknown>

    expect(resumed.status).toBe('completed')
    // No replay: read_file ran once total; run_command ran once, with approval.
    expect(readFileExecutions).toEqual(['a.txt'])
    expect(runCommandExecutions).toHaveLength(1)
    expect(runCommandExecutions[0]).toMatchObject({ approved: true, approvalWorkdir: 'H:/project' })
    expect(harness.bridgeResumes).toHaveLength(1)
    expect(harness.bridgeResumes[0].callId).toBe('ptc-call-outer-2-xyz#1')
    expect(harness.bridgeResumes[0].response.ok).toBe(true)
    expect(harness.attachCalls).toHaveLength(1)
    expect(harness.attachCalls[0].executionId).toContain('call-outer-2')
    expect(harness.execCalls).toHaveLength(1) // exec started exactly once; resume never re-started it.
  })

  it('re-pauses when the resumed execution suspends on a second approval', async () => {
    const harness = buildHarness({
      onExec: async () => ({
        status: 'paused',
        paused: {
          name: 'UserExecApprovalPausedError',
          callId: 'ptc-call-outer-4-abc#0',
          callIndex: 0,
          tool: 'run_command',
          inputJson: '{"command":"first"}',
          command: 'first',
        },
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 1 },
      }),
      onAttach: async () => ({
        status: 'paused',
        paused: {
          name: 'UserExecApprovalPausedError',
          callId: 'ptc-call-outer-4-abc#1',
          callIndex: 1,
          tool: 'run_command',
          inputJson: '{"command":"second"}',
          command: 'second',
        },
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 1, consoleChars: 0, durationMs: 2 },
      }),
    })

    await expect(
      harness.execute(
        { code: 'await run_command({command:"first"}); await run_command({command:"second"})' },
        { toolCallId: 'call-outer-4' }
      )
    ).rejects.toMatchObject({ name: 'UserExecApprovalPausedError', command: 'first' })

    await expect(
      harness.execute(
        { code: 'await run_command({command:"first"}); await run_command({command:"second"})' },
        { toolCallId: 'call-outer-4', approved: true }
      )
    ).rejects.toMatchObject({ name: 'UserExecApprovalPausedError', command: 'second' })
  })

  it('answers a resume with no suspended execution instead of starting a new one', async () => {
    const exec = vi.fn()
    const { tool } = buildProgrammaticToolCallingTool({
      sessionId: 's',
      tools: { read_file: stubTool(), search_files: stubTool(), run_command: stubTool() },
      exec: exec as never,
      attach: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      onBridgeRequest: () => () => {},
      sendBridgeResponse: () => {},
      sendBridgeResume: () => {},
    })
    const result = (await tool.execute!({ code: 'return 1' }, {
      toolCallId: 'call-outer-orphan',
      approved: true,
      messages: [],
    } as never)) as Record<string, unknown>
    expect(String(result.error)).toContain('No suspended')
    expect(exec).not.toHaveBeenCalled()
  })

  it('cancels the worker execution when the tool call is aborted', async () => {
    const cancel = vi.fn(async () => ({ cancelled: true }))
    const { tool } = buildProgrammaticToolCallingTool({
      sessionId: 's',
      tools: { read_file: stubTool(), search_files: stubTool(), run_command: stubTool() },
      // Never resolves on its own; the test aborts and checks the cancel signal.
      exec: () => new Promise<PtcExecOutcome>(() => {}),
      attach: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      cancel,
      onBridgeRequest: () => () => {},
      sendBridgeResponse: () => {},
      sendBridgeResume: () => {},
    })
    const controller = new AbortController()
    const running = tool.execute!({ code: 'await read_file({file_path:"x"})' }, {
      toolCallId: 'call-outer-7',
      abortSignal: controller.signal,
      messages: [],
    } as never)
    controller.abort()
    await new Promise((resolve) => setImmediate(resolve))
    expect(cancel).toHaveBeenCalledWith({ executionId: expect.stringContaining('call-outer-7') })
    void running
  })

  it('formats the final outcome for the model without intermediate results', () => {
    const { tool } = buildProgrammaticToolCallingTool({
      sessionId: 's',
      tools: {},
      exec: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      attach: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      onBridgeRequest: () => () => {},
      sendBridgeResponse: () => {},
      sendBridgeResume: () => {},
    })
    const formatted = tool.toModelOutput?.({
      output: {
        status: 'completed',
        result: 'summary text',
        consoleOutput: '[console.log] progress',
        usage: { bridgeCalls: 3, durationMs: 99 },
        logPath: 'H:/logs/ptc-2.log',
      },
    } as never) as { value: string }
    expect(formatted.value).toContain('Program result:\nsummary text')
    expect(formatted.value).toContain('[console.log] progress')
    expect(formatted.value).toContain('3 tool call(s) in 99 ms')
    expect(formatted.value).toContain('Execution log: H:/logs/ptc-2.log')
    expect(formatted.value).not.toContain('stub result')
  })

  it('rejects empty code before starting an execution', async () => {
    const exec = vi.fn()
    const { tool } = buildProgrammaticToolCallingTool({
      sessionId: 's',
      tools: {},
      exec: exec as never,
      attach: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      onBridgeRequest: () => () => {},
      sendBridgeResponse: () => {},
      sendBridgeResume: () => {},
    })
    const result = (await tool.execute!({ code: '   ' }, {
      toolCallId: 'call-x',
      messages: [],
      abortSignal: undefined,
    } as never)) as Record<string, unknown>
    expect(result.error).toContain('non-empty')
    expect(exec).not.toHaveBeenCalled()
  })

  it('records bridged operation counts for live progress and clears them when the run settles', async () => {
    const harness = buildHarness({
      onExec: async (_params, { fireRequest }) => {
        fireRequest({ callIndex: 0, tool: 'search_files', input: { path: '.', query: 'a' } })
        await tick()
        fireRequest({ callIndex: 1, tool: 'run_command', input: { command: 'git status' } })
        await tick()
        // While the program runs, the transcript can count its operations.
        expect(getPtcProgress('call-outer-progress-1')?.operations).toBe(2)
        return {
          status: 'completed',
          result: '"ok"',
          resultTruncated: false,
          consoleOutput: '',
          consoleTruncated: false,
          usage: { bridgeCalls: 2, consoleChars: 0, durationMs: 5 },
        }
      },
    })
    await harness.execute({ code: 'return 1' }, { toolCallId: 'call-outer-progress-1' })
    expect(getPtcProgress('call-outer-progress-1')).toBeUndefined()
  })

  it('routes bridge requests that arrive after an approval resume', async () => {
    const readFileExecutions: string[] = []
    const readFileTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (input: unknown) => {
        const filePath = String((input as { file_path?: string }).file_path)
        readFileExecutions.push(filePath)
        return { content: `content-of-${filePath}` }
      }) as unknown as ToolSet[string]['execute'],
    }
    const pausedOutcome: PtcExecOutcome = {
      status: 'paused',
      paused: {
        name: 'UserExecApprovalPausedError',
        callId: 'ptc-call-outer-resume-1-xyz#1',
        callIndex: 1,
        tool: 'run_command',
        inputJson: '{"command":"git push"}',
        command: 'git push',
      },
      consoleOutput: '',
      consoleTruncated: false,
      usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 3 },
    }

    let harnessRef: Harness | null = null
    const runCommandTool: ToolSet[string] = {
      description: 'test',
      inputSchema: testInputSchema,
      execute: (async (_input: unknown, callOptions: Record<string, unknown>) => {
        if (callOptions.approved === true) {
          // The program continues past the approved call: the worker issues
          // further calls that must be routed through the resume's subscription.
          const toolCallId = String(callOptions.toolCallId)
          const executionId = toolCallId.slice(0, toolCallId.lastIndexOf('#'))
          const callback = harnessRef?.getBridgeCallback()
          if (!callback) throw new Error('no bridge subscription during resume')
          callback({
            executionId,
            callId: `${executionId}#2`,
            callIndex: 2,
            tool: 'read_file',
            input: { file_path: 'b.txt' },
          })
          callback({
            executionId,
            callId: `${executionId}#3`,
            callIndex: 3,
            tool: 'read_file',
            input: { file_path: 'c.txt' },
          })
          await tick()
        }
        return { stdout: 'pushed' }
      }) as unknown as ToolSet[string]['execute'],
    }

    const harness = buildHarness({
      tools: { read_file: readFileTool, search_files: stubTool(), run_command: runCommandTool },
      onExec: async (_params, { fireRequest }) => {
        fireRequest({ callIndex: 0, tool: 'read_file', input: { file_path: 'a.txt' } })
        await tick()
        return pausedOutcome
      },
      onAttach: async () => ({
        status: 'completed',
        result: '["content-of-a.txt","pushed","content-of-b.txt","content-of-c.txt"]',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 4, consoleChars: 0, durationMs: 9 },
      }),
    })
    harnessRef = harness

    await expect(harness.execute({ code: 'return 1' }, { toolCallId: 'call-outer-resume-1' })).rejects.toMatchObject({
      name: 'UserExecApprovalPausedError',
    })

    const resumed = (await harness.execute(
      { code: 'return 1' },
      { toolCallId: 'call-outer-resume-1', approved: true }
    )) as Record<string, unknown>

    expect(resumed.status).toBe('completed')
    // The pre-approval call ran once; the post-approval calls were routed
    // through the resume's subscription instead of being dropped.
    expect(readFileExecutions).toEqual(['a.txt', 'b.txt', 'c.txt'])
    const postApproval = harness.bridgeResponses.filter(
      (entry) => entry.callId.endsWith('#2') || entry.callId.endsWith('#3')
    )
    expect(postApproval).toHaveLength(2)
    expect(postApproval.every((entry) => entry.response.ok)).toBe(true)
  })

  it('guidance steers multi-step work into one program and keeps single operations direct', () => {
    const { tool, description } = buildProgrammaticToolCallingTool({
      sessionId: 's',
      tools: {},
      exec: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      attach: async () => ({
        status: 'completed',
        result: '',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
      }),
      onBridgeRequest: () => () => {},
      sendBridgeResponse: () => {},
      sendBridgeResume: () => {},
    })
    // The tool description carries the decision rule and the simple-op carve-out.
    expect(tool.description).toContain('three or more tool operations')
    expect(tool.description).toContain('simple, isolated operations')
    // The agent instructions injected next to the toolset carry the same rule.
    expect(PTC_TOOL_SELECTION_INSTRUCTIONS).toContain('three or more tool operations')
    expect(PTC_TOOL_SELECTION_INSTRUCTIONS).toContain('Batch operations')
    expect(PTC_TOOL_SELECTION_INSTRUCTIONS).toContain('Repository verification')
    expect(description).toContain('three or more tool operations')
    expect(description).toContain('repository verification')
  })

  it('keeps the operation count across an approval pause and clears it when the resume settles', async () => {
    const pausedOutcome: PtcExecOutcome = {
      status: 'paused',
      paused: {
        name: 'UserExecApprovalPausedError',
        callId: 'ptc-call-outer-progress-2-xyz#1',
        callIndex: 1,
        tool: 'run_command',
        inputJson: '{"command":"git push"}',
        command: 'git push',
      },
      consoleOutput: '',
      consoleTruncated: false,
      usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 3 },
    }
    let phase = 0
    const harness = buildHarness({
      onExec: async (_params, { fireRequest }) => {
        phase += 1
        if (phase === 1) {
          fireRequest({ callIndex: 0, tool: 'read_file', input: { file_path: 'a.txt' } })
          await tick()
          return pausedOutcome
        }
        return pausedOutcome
      },
      onAttach: async () => ({
        status: 'completed',
        result: '"done"',
        resultTruncated: false,
        consoleOutput: '',
        consoleTruncated: false,
        usage: { bridgeCalls: 2, consoleChars: 0, durationMs: 9 },
      }),
    })

    await expect(harness.execute({ code: 'return 1' }, { toolCallId: 'call-outer-progress-2' })).rejects.toMatchObject({
      name: 'UserExecApprovalPausedError',
    })
    // The approval step can still report how far the program got.
    expect(getPtcProgress('call-outer-progress-2')?.operations).toBe(1)

    await harness.execute({ code: 'return 1' }, { toolCallId: 'call-outer-progress-2', approved: true })
    expect(getPtcProgress('call-outer-progress-2')).toBeUndefined()
  })
})
