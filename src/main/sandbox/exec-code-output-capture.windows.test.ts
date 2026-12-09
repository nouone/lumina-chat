import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

/**
 * End-to-end check of the code_execution output-capture contract:
 * renderer tool -> LocalSandboxProvider -> sandbox:exec-code IPC handler -> execCode ->
 * real child process -> capture file -> model-facing text -> retrieval through the same tool.
 *
 * Only the Electron transport is replaced: ipcMain.handle records the production handler and the
 * platform bridge calls it in-process. Every handler, provider, tool, and file operation is real.
 * Windows-only because it uses the native no-OS-sandbox backend; the SRT backend needs bubblewrap.
 */

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, params: unknown) => unknown>(),
}))

vi.mock('electron', () => {
  const os = require('node:os') as typeof import('node:os')
  const nodePath = require('node:path') as typeof import('node:path')
  return {
    app: {
      isPackaged: false,
      getAppPath: () => process.cwd(),
      getPath: () => nodePath.join(os.tmpdir(), `chatbox-capture-ipc-userdata-${process.pid}`),
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, params: unknown) => unknown) => {
        mocks.handlers.set(channel, handler)
      },
    },
    utilityProcess: {},
  }
})
vi.mock('../util', () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/lib/utils', () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/platform', () => {
  const call = (channel: string) => (params: unknown) => {
    const handler = mocks.handlers.get(channel)
    if (!handler) throw new Error(`No sandbox handler registered for ${channel}`)
    return handler({}, params)
  }
  return {
    default: {
      type: 'desktop',
      sandboxInitTemp: call('sandbox:init-temp'),
      sandboxExecCode: call('sandbox:exec-code'),
      sandboxStatus: call('sandbox:status'),
      sandboxRead: call('sandbox:read'),
      sandboxKill: call('sandbox:kill'),
      sandboxReset: call('sandbox:reset'),
    },
  }
})

import { buildCodeExecutionTools } from '@/packages/model-calls/toolsets/code-execution'
import { LocalSandboxProvider } from '@/sandbox/local-provider'
import { configureCommandOutputCaptureRoot, getCommandOutputCaptureRoot } from '../command-output-capture'
import { registerSandboxIPCHandlers } from './ipc-handlers'

interface ToolResult {
  stdout: string
  stderr: string
  exitCode: number
  outputFile?: string
  outputTruncated?: boolean
  outputFilter?: Record<string, unknown>
}

const sessionId = `capture-ipc-${randomUUID()}`
const lineCount = 3_000
const stderrLineCount = 500
let captureRoot: string
let sandboxWorkDir: string
let provider: LocalSandboxProvider
let codeExecution: ReturnType<typeof buildCodeExecutionTools>['tools']['code_execution']

async function toModelText(output: unknown): Promise<string> {
  const result = (await codeExecution.toModelOutput?.({ toolCallId: 'probe', input: {}, output })) as { value: string }
  return result.value
}

async function runCode(
  code: string,
  toolCallId: string,
  extraInput: Record<string, unknown> = {}
): Promise<ToolResult> {
  if (!codeExecution.execute) throw new Error('code_execution execute missing')
  return (await codeExecution.execute(
    { code, language: 'node', timeout: 60_000, ...extraInput },
    { toolCallId, messages: [], context: {} }
  )) as ToolResult
}

describe.skipIf(process.platform !== 'win32')('code_execution output capture over the real IPC path', () => {
  beforeAll(async () => {
    captureRoot = mkdtempSync(path.join(tmpdir(), 'chatbox-capture-ipc-'))
    // Isolated capture root: the test must not write into the app's production capture directory.
    configureCommandOutputCaptureRoot(captureRoot)
    registerSandboxIPCHandlers()

    provider = new LocalSandboxProvider()
    provider.setExtraWritableDirs([])
    codeExecution = buildCodeExecutionTools({ sessionId, files: [], provider }).tools.code_execution

    const status = await provider.getStatus()
    sandboxWorkDir = status.workingDirectory ?? path.join(tmpdir(), 'chatbox-sandbox', sessionId)
  })

  afterAll(async () => {
    await provider.reset()
    rmSync(captureRoot, { recursive: true, force: true })
    rmSync(sandboxWorkDir, { recursive: true, force: true })
  })

  test('short-line output past the 2,000-line limit stays recoverable end to end', async () => {
    const result = await runCode(
      `for (let i = 1; i <= ${lineCount}; i++) console.log('L' + i);` +
        `for (let i = 1; i <= ${stderrLineCount}; i++) console.error('E' + i);`,
      'tool-e2e-lines'
    )

    // 1. The agent receives the truncated inline output with the existing notice.
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/^\[Output truncated\. Showing last 2000 of 3001 lines\.\]/)
    expect(result.stdout).toContain('L3000')
    expect(result.stdout).not.toContain('\nL1\n')
    // Below the renderer's own 50,000-character budget, so the surfacing came from the executor.
    expect(result.stdout.length).toBeLessThan(50_000)
    // stderr stayed complete inline (501 lines), so it is not what forced retention.
    expect(result.stderr).toContain('E500')
    expect(result.stderr).not.toContain('[Output truncated')
    // The tool deliberately does not forward the executor's internal flag to the model.
    expect(result).not.toHaveProperty('outputTruncated')

    // 2. The result carries an absolute capture path the agent can read.
    if (!result.outputFile) throw new Error('line-count truncation reached the agent with no outputFile')
    expect(path.isAbsolute(result.outputFile)).toBe(true)
    expect(result.outputFile.startsWith(getCommandOutputCaptureRoot())).toBe(true)
    expect(existsSync(result.outputFile)).toBe(true)

    // 3. The capture holds both streams in full.
    const captured = readFileSync(result.outputFile, 'utf8')
    expect(captured).toContain('STDOUT\n')
    expect(captured).toContain('STDERR\n')
    const capturedLines = captured.split('\n')
    const capturedStdout = capturedLines.filter((line) => /^L\d+$/.test(line))
    const capturedStderr = capturedLines.filter((line) => /^E\d+$/.test(line))
    expect(capturedStdout).toEqual(Array.from({ length: lineCount }, (_, index) => `L${index + 1}`))
    expect(capturedStderr).toHaveLength(stderrLineCount)
    // Exactly the lines the inline result dropped are the ones only the capture has.
    const inline = new Set(result.stdout.split('\n'))
    expect(capturedStdout.filter((line) => !inline.has(line))).toEqual(capturedStdout.slice(0, 1001))

    // 4. The model-facing text names the capture and how to read it.
    const modelText = await toModelText(result)
    expect(modelText).toContain('[Output truncated. Showing last 2000 of 3001 lines.]')
    expect(modelText).toContain(`Output capture: ${result.outputFile}`)
    expect(modelText).toContain('complete untruncated stdout and stderr')

    // 5. The agent retrieves the omitted head through the same tool.
    const retrieval = await runCode(
      `const fs = require('fs');` +
        `const lines = fs.readFileSync(${JSON.stringify(result.outputFile)}, 'utf8').split('\\n');` +
        `const out = lines.filter((line) => /^L\\d+$/.test(line));` +
        `const err = lines.filter((line) => /^E\\d+$/.test(line));` +
        `console.log('STDOUT_LINES=' + out.length, 'FIRST=' + out[0], 'LINE1001=' + out[1000], ` +
        `'LAST=' + out[out.length - 1], 'STDERR_LINES=' + err.length, 'FIRST_ERR=' + err[0]);`,
      'tool-e2e-retrieval'
    )

    expect(retrieval.exitCode).toBe(0)
    expect(retrieval.stdout).toContain(`STDOUT_LINES=${lineCount}`)
    expect(retrieval.stdout).toContain('FIRST=L1')
    expect(retrieval.stdout).toContain('LINE1001=L1001')
    expect(retrieval.stdout).toContain('LAST=L3000')
    expect(retrieval.stdout).toContain(`STDERR_LINES=${stderrLineCount}`)
    expect(retrieval.stdout).toContain('FIRST_ERR=E1')
    // A complete inline result keeps the existing behavior: no capture path is surfaced.
    expect(retrieval).not.toHaveProperty('outputFile')
    expect(await toModelText(retrieval)).not.toContain('Output capture:')
  })

  test('output_filter runs on the complete stream before the inline cut and leaves the capture whole', async () => {
    const result = await runCode(
      `console.log('HEAD_MARKER_LINE before the noise');` +
        `for (let i = 1; i <= ${lineCount}; i++) console.log('L' + i);` +
        `console.log('TAIL_MARKER_LINE after the noise');`,
      'tool-e2e-filter',
      { output_filter: { patterns: ['MARKER_LINE'], context_lines: 1 } }
    )

    // The head marker sits past the executor's 2,000-line tail cut, so it only survives because the
    // filter ran on the complete stream before that cut; the exit code is untouched.
    expect(result.exitCode).toBe(0)
    expect(result.stdout.split('\n')).toEqual([
      'HEAD_MARKER_LINE before the noise',
      'L1',
      `[... ${lineCount - 2} lines skipped ...]`,
      'L3000',
      'TAIL_MARKER_LINE after the noise',
      // The stream's final newline is a real trailing line, kept here as context of the last match.
      '',
    ])
    expect(result.stdout).not.toContain('[Output truncated')
    expect(result.outputFilter).toMatchObject({
      patterns: ['MARKER_LINE'],
      contextLines: 1,
      matchedLines: 2,
      keptLines: 5,
      totalLines: lineCount + 3,
    })

    // The capture still holds every line the filter dropped, in full and unfiltered.
    if (!result.outputFile) throw new Error('lossy filtered result reached the agent with no outputFile')
    const captured = readFileSync(result.outputFile, 'utf8')
    const capturedStdout = captured.split('\n').filter((line) => /^L\d+$/.test(line))
    expect(capturedStdout).toEqual(Array.from({ length: lineCount }, (_, index) => `L${index + 1}`))
    expect(captured).toContain('HEAD_MARKER_LINE before the noise')

    // The model-facing text explains the omission and names the unfiltered fallback.
    const modelText = await toModelText(result)
    expect(modelText).toContain(
      `Output filter applied (patterns: "MARKER_LINE"; 1 context line; case-sensitive): showing 5 of ${lineCount + 3} lines; 2 matched.`
    )
    expect(modelText).toContain('The full output capture is unfiltered.')
    expect(modelText).toContain(`Output capture: ${result.outputFile}`)
  })
})
