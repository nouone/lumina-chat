// @ts-nocheck — test file with heavily mocked types

import { sandboxAttachmentParsedRelPath, sandboxAttachmentRelPath } from '@shared/sandbox/attachment-path'
import { SANDBOX_EXEC_ERROR_CODES } from '@shared/sandbox-provider'
import { asSchema } from 'ai'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const { sandboxKillMock, fsReadMock } = vi.hoisted(() => ({ sandboxKillMock: vi.fn(), fsReadMock: vi.fn() }))

vi.mock('@/lib/utils', () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/platform', () => ({
  default: { type: 'desktop', sandboxKill: sandboxKillMock, fsRead: fsReadMock },
}))

import { buildCodeExecutionTools } from './code-execution'

const createMockProvider = () => ({
  type: 'local' as const,
  init: vi.fn().mockResolvedValue({ success: true }),
  reset: vi.fn(),
  getStatus: vi.fn().mockResolvedValue({ initialized: true }),
  copyFileIn: vi.fn().mockResolvedValue({ success: true }),
  copyBlobIn: vi.fn().mockResolvedValue({ success: true }),
  readFileOut: vi.fn().mockResolvedValue({ success: true, content: 'test content' }),
  exportFile: vi.fn().mockResolvedValue({ success: true }),
  persistArtifact: vi.fn().mockResolvedValue({ success: true, artifactPath: '/durable/artifact' }),
  exec: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
  checkAvailability: vi.fn().mockResolvedValue({ available: true }),
})

async function toModelOutput(tool: unknown, output: unknown) {
  const mapper = tool as {
    toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => Promise<unknown> | unknown
  }
  return await mapper.toModelOutput({ toolCallId: 'tool-call-id', input: {}, output })
}

describe('buildCodeExecutionTools', () => {
  let mockProvider: ReturnType<typeof createMockProvider>

  beforeEach(() => {
    mockProvider = createMockProvider()
    vi.clearAllMocks()
  })

  test('returns tools and description', () => {
    const result = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(result.tools).toBeDefined()
    expect(result.description).toBeDefined()
    expect(typeof result.description).toBe('string')
    expect(result.description.length).toBeGreaterThan(0)
  })

  test('description explains Node/PowerShell/Bash runtime and discourages installs', () => {
    const result = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    expect(result.description).toContain('Available Runtime')
    expect(result.description).toContain('Node.js')
    expect(result.description).toContain('Bash')
    expect(result.description).toContain('PowerShell')
    expect(result.description).toContain('Node.js built-ins')
    expect(result.description).toContain('standalone HTML with inline SVG or Canvas')
    expect(result.description).toContain('Python is not available')
    expect(result.description).toContain('Package Installation')
    expect(result.description).toContain('Avoid installing packages')
    expect(result.description).toContain('Do not use sudo, apt, brew')
  })

  test('description keeps file tag guidance aligned with injected context', () => {
    const result = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    expect(result.description).toContain('<ATTACHMENT_FILE>')
    expect(result.description).toContain('<SANDBOX_PATH>')
    expect(result.description).toContain('<PARSED_SANDBOX_PATH>')
    expect(result.description).toContain('read PARSED_SANDBOX_PATH sequentially')
    expect(result.description).toContain('Use retrieval only to supplement specific gaps')
  })

  test('returns code_execution tool', () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(tools.code_execution).toBeDefined()
  })

  test('returns read_file tool', () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(tools.read_file).toBeDefined()
  })

  test('does not return parse_file tool (removed — files are pre-parsed)', () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(tools.parse_file).toBeUndefined()
  })

  test('returns create_download tool', () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(tools.create_download).toBeDefined()
  })

  test('code_execution tool calls provider.init on first execute (lazy init)', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    expect(mockProvider.init).not.toHaveBeenCalled()

    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }
    await tool.execute({ code: 'console.log("hello")', language: 'node' }, {})

    expect(mockProvider.init).toHaveBeenCalledWith('test-session')
  })

  test('code_execution tool calls provider.exec with the code and language', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: 'console.log("hello world")', language: 'node' }, {})

    expect(mockProvider.exec).toHaveBeenCalledWith({
      code: 'console.log("hello world")',
      language: 'node',
      timeout: expect.any(Number),
    })
  })

  test('code_execution forwards toolCallId for operation-log correlation', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: 'console.log("hello world")', language: 'node' }, { toolCallId: 'tool-call-1' })

    expect(mockProvider.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'tool-call-1',
      })
    )
  })

  test('code_execution forwards PowerShell as a first-class execution language', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: "Write-Output 'hello'", language: 'powershell' }, {})

    expect(mockProvider.exec).toHaveBeenCalledWith({
      code: "Write-Output 'hello'",
      language: 'powershell',
      timeout: expect.any(Number),
    })
  })

  test('code_execution tool returns stdout, stderr, and exitCode', async () => {
    mockProvider.exec.mockResolvedValue({ stdout: 'hello world\n', stderr: '', exitCode: 0 })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number }>
    }

    const result = await tool.execute({ code: 'console.log("hello world")', language: 'node' }, {})

    expect(result.stdout).toBe('hello world\n')
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
  })

  test('global abort kills the sandbox command and preserves captured output', async () => {
    let finishExecution: ((result: { stdout: string; stderr: string; exitCode: number }) => void) | undefined
    mockProvider.exec.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishExecution = resolve
        })
    )
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: { abortSignal: AbortSignal; toolCallId: string }
      ) => Promise<{ stdout: string; stderr: string; exitCode: number; cancelled?: boolean }>
    }
    const controller = new AbortController()
    const execution = tool.execute(
      { code: 'while true; do echo tick; done', language: 'bash' },
      { abortSignal: controller.signal, toolCallId: 'tool-call-running' }
    )
    await vi.waitFor(() => expect(mockProvider.exec).toHaveBeenCalledTimes(1))

    controller.abort()
    expect(sandboxKillMock).toHaveBeenCalledWith({
      sessionId: 'test-session',
      toolCallId: 'tool-call-running',
    })
    finishExecution?.({ stdout: 'tick\n', stderr: '', exitCode: 1 })

    await expect(execution).resolves.toEqual({
      stdout: 'tick\n',
      stderr: '',
      exitCode: 130,
      errorCode: undefined,
      cancelled: true,
    })
  })

  test('marks cancellation that happens during sandbox setup', async () => {
    let finishSetup: ((result: { success: boolean }) => void) | undefined
    mockProvider.init.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSetup = resolve
        })
    )
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: { abortSignal: AbortSignal; toolCallId: string }
      ) => Promise<{ stdout: string; stderr: string; exitCode: number; cancelled?: boolean }>
    }
    const controller = new AbortController()
    const execution = tool.execute(
      { code: 'console.log("never started")', language: 'node' },
      { abortSignal: controller.signal, toolCallId: 'tool-call-setup' }
    )
    await vi.waitFor(() => expect(mockProvider.init).toHaveBeenCalledTimes(1))

    controller.abort()
    finishSetup?.({ success: true })

    await expect(execution).resolves.toEqual({
      stdout: '',
      stderr: '',
      exitCode: 130,
      cancelled: true,
    })
    expect(mockProvider.exec).not.toHaveBeenCalled()
    expect(sandboxKillMock).not.toHaveBeenCalled()
  })

  test('code_execution maps structured output to readable model text', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    await expect(toModelOutput(tools.code_execution, { stdout: 'hello\n', stderr: '', exitCode: 0 })).resolves.toEqual({
      type: 'text',
      value: 'Exit code: 0\n\nStdout:\nhello\n',
    })
  })

  test('code_execution maps success with no output to an explicit no-output result', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    await expect(toModelOutput(tools.code_execution, { stdout: '', stderr: '', exitCode: 0 })).resolves.toEqual({
      type: 'text',
      value: 'Exit code: 0\n\n(no output)',
    })
  })

  test('read_file maps content and pagination hint to readable model text', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    await expect(
      toModelOutput(tools.read_file, {
        content: 'line one',
        hint: '[Showing lines 1-1 of 2. Use offset=2 to continue.]',
      })
    ).resolves.toEqual({
      type: 'text',
      value: 'line one\n\n[Showing lines 1-1 of 2. Use offset=2 to continue.]',
    })
  })

  test('read_file maps empty content to an empty-file result', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    await expect(toModelOutput(tools.read_file, { content: '' })).resolves.toEqual({
      type: 'text',
      value: 'File is empty.',
    })
  })

  test('read_file delegates bounded reads without invoking Bash', async () => {
    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: 'line two',
      startLine: 2,
      endLine: 2,
      totalLines: 3,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.read_file as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const result = await tool.execute({ file_path: 'report.txt', offset: 2, limit: 1 }, {})

    expect(mockProvider.readFileOut).toHaveBeenCalledWith('report.txt', { offset: 2, limit: 1 })
    expect(mockProvider.exec).not.toHaveBeenCalled()
    expect(result).toMatchObject({ content: 'line two', startLine: 2, endLine: 2, totalLines: 3 })
  })

  test('read_file preserves a final line without a trailing newline', async () => {
    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: 'single line without newline',
      startLine: 1,
      endLine: 1,
      totalLines: 1,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.read_file as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const result = await tool.execute({ file_path: 'note.txt' }, {})
    expect(result).toEqual({
      file_path: 'note.txt',
      content: 'single line without newline',
      startLine: 1,
      endLine: 1,
      totalLines: 1,
    })
    await expect(toModelOutput(tool, result)).resolves.toEqual({
      type: 'text',
      value: 'single line without newline\n\n[Showing lines 1-1 of 1.]',
    })
  })

  test('read_file returns an empty-file result instead of an offset error', async () => {
    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: '',
      startLine: 1,
      endLine: 0,
      totalLines: 0,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.read_file as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const result = await tool.execute({ file_path: 'empty.txt' }, {})

    expect(result).toEqual({ file_path: 'empty.txt', content: '', totalLines: 0 })
    await expect(toModelOutput(tool, result)).resolves.toEqual({ type: 'text', value: 'File is empty.' })
  })

  test('read_file preserves a selected blank line', async () => {
    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: '',
      startLine: 1,
      endLine: 1,
      totalLines: 1,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.read_file as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const result = await tool.execute({ file_path: 'blank.txt' }, {})

    expect(result).toMatchObject({ content: '', startLine: 1, endLine: 1, totalLines: 1 })
    await expect(toModelOutput(tool, result)).resolves.toEqual({
      type: 'text',
      value: '[Selected lines are blank.]\n\n[Showing lines 1-1 of 1.]',
    })
  })

  test.each(['sandbox', 'host'])(
    'read_file exposes long-line recovery instructions on the final page for %s reads',
    async (source) => {
      const response = {
        success: true,
        content: `${'x'.repeat(1997)}...`,
        startLine: 2,
        endLine: 2,
        totalLines: 2,
        truncatedLineCount: 1,
      }
      mockProvider.readFileOut.mockResolvedValue(response)
      fsReadMock.mockResolvedValue(response)
      const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
      const filePath = source === 'host' ? '/outside/long.txt' : 'long.txt'
      const result = await tools.read_file.execute({ file_path: filePath, offset: 2, limit: 1 }, {})
      expect(result).toMatchObject({ truncatedLineCount: 1, startLine: 2, endLine: 2, totalLines: 2 })
      const output = await toModelOutput(tools.read_file, result)
      expect(output.value).toContain('[Showing lines 2-2 of 2.]')
      expect(output.value).toContain('Reducing limit cannot recover')
      expect(output.value).toContain('bounded character chunks')
      expect(output.value).not.toContain('Use offset=3 to continue')
      if (source === 'host') expect(fsReadMock).toHaveBeenCalledWith({ filePath, offset: 2, limit: 1 })
    }
  )

  test.each([
    { scriptTool: undefined, reader: 'code_execution' },
    { scriptTool: 'code_execution', reader: 'code_execution' },
    { scriptTool: 'run_command', reader: 'a Node.js script run through run_command' },
  ])('read_file recovery guidance names the registered script tool ($scriptTool)', async ({ scriptTool, reader }) => {
    const { tools } = buildCodeExecutionTools({
      sessionId: 'test-session',
      files: [],
      provider: mockProvider,
      scriptTool,
    })
    expect(tools.read_file.description).toContain(`read them in character chunks with ${reader}.`)

    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: `${'x'.repeat(1997)}...`,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncatedLineCount: 1,
    })
    const shortenedLine = await toModelOutput(
      tools.read_file,
      await tools.read_file.execute({ file_path: 'long.txt' }, {})
    )
    expect(shortenedLine.value).toContain(`Use ${reader} to read the same text file`)

    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: 'x'.repeat(60_000),
      startLine: 1,
      endLine: 100,
      totalLines: 200,
    })
    const shortenedOutput = await toModelOutput(
      tools.read_file,
      await tools.read_file.execute({ file_path: 'long.txt' }, {})
    )
    expect(shortenedOutput.value).toContain(`use ${reader} to read bounded character chunks`)

    if (scriptTool === 'run_command') {
      for (const text of [tools.read_file.description, shortenedLine.value, shortenedOutput.value]) {
        expect(text).not.toContain('code_execution')
      }
    }
    expect(tools.create_download.description).not.toContain('code_execution')
    expect(tools.create_download.description).toContain('Never present sandbox paths as download links')
  })

  test('description leaves platform shell guidance to the working-directory section', () => {
    const { description } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    expect(description).not.toContain('On Windows')
    expect(description).toContain('refer the user to the download card')
  })

  test('read_file requests a retry before advancing when the total output is shortened', async () => {
    mockProvider.readFileOut.mockResolvedValue({
      success: true,
      content: 'x'.repeat(60_000),
      startLine: 1,
      endLine: 100,
      totalLines: 200,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const result = await tools.read_file.execute({ file_path: 'long.txt' }, {})
    expect(result.contentTruncated).toBe(true)
    const output = await toModelOutput(tools.read_file, result)
    expect(output.value).toContain('Reread offset=1 with a smaller limit before advancing')
    expect(output.value).not.toContain('Use offset=101 to continue')
  })

  test('read_file returns provider errors without invoking Bash', async () => {
    mockProvider.readFileOut.mockResolvedValue({ success: false, error: 'read failed' })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.read_file as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    await expect(tool.execute({ file_path: 'missing.txt' }, {})).resolves.toEqual({ error: 'read failed' })
    expect(mockProvider.exec).not.toHaveBeenCalled()
  })

  test('read_file rejects raster images instead of decoding them as text', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    const result = await tools.read_file.execute({ file_path: '/Users/me/Desktop/Chart.PNG' }, {})

    expect(result.error).toContain('image files cannot be viewed in this session')
    expect(mockProvider.readFileOut).not.toHaveBeenCalled()
    expect(fsReadMock).not.toHaveBeenCalled()
  })

  test('read_file keeps reading SVG files as text', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })

    await tools.read_file.execute({ file_path: 'icon.svg' }, {})

    expect(mockProvider.readFileOut).toHaveBeenCalledWith('icon.svg', expect.anything())
  })

  test('code_execution surfaces the output capture path when the executor shortened the inline result', async () => {
    const capturePath = 'C:\\Users\\me\\AppData\\Roaming\\Wao\\command-output\\tool-call-large-1.txt'
    mockProvider.exec.mockResolvedValue({
      stdout: `[Output truncated. Showing last 800 of 1200 lines.]\n\n${'tail line\n'.repeat(800)}`,
      stderr: '',
      exitCode: 0,
      outputFile: capturePath,
      outputTruncated: true,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number; outputFile?: string }>
    }

    const result = await tool.execute({ code: 'console.log(1)', language: 'node' }, { toolCallId: 'tool-call-large' })

    expect(result.exitCode).toBe(0)
    expect(result.outputFile).toBe(capturePath)
    const text = await toModelOutput(tools.code_execution, result)
    expect(text).toEqual({
      type: 'text',
      value: expect.stringContaining(`Output capture: ${capturePath}`),
    })
    expect((text as { value: string }).value).toContain('complete untruncated stdout and stderr')
    expect((text as { value: string }).value).toContain('read_file (offset/limit)')
  })

  test('code_execution surfaces the capture path when it shortens output the executor returned whole', async () => {
    const capturePath = 'C:\\temp\\command-output\\tool-call-renderer-cut.txt'
    mockProvider.exec.mockResolvedValue({
      stdout: 'y'.repeat(52_000),
      stderr: '',
      exitCode: 0,
      outputFile: capturePath,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number; outputFile?: string }>
    }

    const result = await tool.execute(
      { code: 'console.log(1)', language: 'node' },
      { toolCallId: 'tool-call-renderer-cut' }
    )

    expect(result.stdout.length).toBeLessThan(52_000)
    expect(result.stdout).toContain('... [truncated 2000 characters] ...')
    expect(result.outputFile).toBe(capturePath)
  })

  test('code_execution omits the capture path when the inline output was already complete', async () => {
    mockProvider.exec.mockResolvedValue({
      stdout: 'short output',
      stderr: 'short warning',
      exitCode: 0,
      outputFile: 'C:\\temp\\command-output\\unused.txt',
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number; outputFile?: string }>
    }

    const result = await tool.execute({ code: 'console.log(1)', language: 'node' }, { toolCallId: 'tool-call-small' })

    expect(result).toMatchObject({ stdout: 'short output', stderr: 'short warning' })
    expect(result).not.toHaveProperty('outputFile')
    const text = await toModelOutput(tools.code_execution, result)
    expect((text as { value: string }).value).not.toContain('Output capture:')
  })

  test('code_execution tool handles non-zero exit code', async () => {
    mockProvider.exec.mockResolvedValue({ stdout: '', stderr: 'ReferenceError: x is not defined', exitCode: 1 })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number }>
    }

    const result = await tool.execute({ code: 'console.log(x)', language: 'node' }, {})

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('ReferenceError')
  })

  test('code_execution preserves a structured sandbox error code for the UI and model', async () => {
    mockProvider.exec.mockResolvedValue({
      stdout: '',
      stderr: 'bash is not available',
      exitCode: 127,
      errorCode: SANDBOX_EXEC_ERROR_CODES.BASH_NOT_AVAILABLE,
    })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const result = await tool.execute({ code: 'echo hello', language: 'bash' }, {})

    expect(result.errorCode).toBe(SANDBOX_EXEC_ERROR_CODES.BASH_NOT_AVAILABLE)
    await expect(toModelOutput(tools.code_execution, result)).resolves.toEqual({
      type: 'text',
      value: 'Exit code: 127\n\nError code: BASH_NOT_AVAILABLE\n\nStderr:\nbash is not available',
    })
  })

  test('seeds attachments in one batch when the provider supports it', async () => {
    const seedBlobsIn = vi.fn().mockResolvedValue({
      success: true,
      results: [
        { targetFilename: sandboxAttachmentRelPath('report.html', 'raw-1'), success: true, skipped: false },
        { targetFilename: sandboxAttachmentRelPath('report.html', 'raw-2'), success: true, skipped: true },
      ],
    })
    const { tools } = buildCodeExecutionTools({
      sessionId: 'test-session',
      files: [
        { storageKey: 'parsed-1', rawStorageKey: 'raw-1', id: 'id-1', name: 'report.html' },
        { storageKey: 'parsed-2', rawStorageKey: 'raw-2', id: 'id-2', name: 'report.html' },
      ],
      provider: { ...mockProvider, seedBlobsIn },
    })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: 'console.log(1)', language: 'node' }, {})

    expect(seedBlobsIn).toHaveBeenCalledTimes(1)
    expect(seedBlobsIn).toHaveBeenCalledWith([
      { blobKey: 'raw-1', targetFilename: sandboxAttachmentRelPath('report.html', 'raw-1') },
      { blobKey: 'raw-2', targetFilename: sandboxAttachmentRelPath('report.html', 'raw-2') },
    ])
    expect(mockProvider.copyBlobIn).not.toHaveBeenCalled()
  })

  test('seeds same-named attachments to distinct identity paths', async () => {
    const { tools } = buildCodeExecutionTools({
      sessionId: 'test-session',
      files: [
        { storageKey: 'parsed-1', rawStorageKey: 'raw-1', id: 'id-1', name: 'report.html' },
        { storageKey: 'parsed-2', rawStorageKey: 'raw-2', id: 'id-2', name: 'report.html' },
        { storageKey: 'parsed-xlsx', rawStorageKey: 'raw-xlsx', id: 'id-3', name: 'budget.xlsx' },
      ],
      provider: mockProvider,
    })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: 'console.log(1)', language: 'node' }, {})

    const destA = sandboxAttachmentRelPath('report.html', 'raw-1')
    const destB = sandboxAttachmentRelPath('report.html', 'raw-2')
    const destXlsx = sandboxAttachmentRelPath('budget.xlsx', 'raw-xlsx')
    expect(destA).not.toBe(destB)
    expect(mockProvider.copyBlobIn).toHaveBeenCalledWith('raw-1', destA)
    expect(mockProvider.copyBlobIn).toHaveBeenCalledWith('raw-2', destB)
    expect(mockProvider.copyBlobIn).toHaveBeenCalledWith('raw-xlsx', destXlsx)
    expect(mockProvider.copyBlobIn).toHaveBeenCalledWith('parsed-xlsx', sandboxAttachmentParsedRelPath(destXlsx))
    expect(mockProvider.copyBlobIn).not.toHaveBeenCalledWith('raw-1', 'report.html')
  })

  test('provider.init is called only once across multiple executions', async () => {
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>
    }

    await tool.execute({ code: 'console.log(1)', language: 'node' }, {})
    await tool.execute({ code: 'console.log(2)', language: 'node' }, {})

    expect(mockProvider.init).toHaveBeenCalledTimes(1)
  })

  test('code_execution tool returns error when sandbox init fails', async () => {
    mockProvider.init.mockResolvedValue({ success: false, error: 'Docker not available' })
    const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider: mockProvider })
    const tool = tools.code_execution as {
      execute: (
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<{ stdout: string; stderr: string; exitCode: number }>
    }

    const result = await tool.execute({ code: 'console.log(1)', language: 'node' }, {})

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Sandbox')
  })

  describe('code_execution output_filter', () => {
    interface FilteredExecResult {
      stdout: string
      stderr: string
      exitCode: number
      outputFile?: string
      outputFilter?: Record<string, unknown>
    }

    function execTool(provider: ReturnType<typeof createMockProvider>) {
      const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider })
      return {
        tools,
        tool: tools.code_execution as {
          description: string
          inputSchema: unknown
          execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<FilteredExecResult>
        },
      }
    }

    /** 6,000 padded lines: far past the tool's own 50,000-character inline budget. */
    function noisyStream(markerAt: number): string {
      return Array.from({ length: 6000 }, (_, index) =>
        index === markerAt ? 'MIDDLE_MATCH keeps this line' : `line ${index} ${'pad'.repeat(20)}`
      ).join('\n')
    }

    test('filters before truncation, so a match inside the cut region survives', async () => {
      const provider = createMockProvider()
      const raw = noisyStream(3000)
      provider.exec.mockResolvedValue({
        stdout: raw,
        stderr: '',
        exitCode: 0,
        outputFile: 'C:\\temp\\command-output\\filter-before-truncation.txt',
      })
      const { tool, tools } = execTool(provider)

      const filtered = await tool.execute(
        { code: 'process.stdout.write("x")', output_filter: { patterns: ['MIDDLE_MATCH'] } },
        { toolCallId: 'tool-filter-before-truncation' }
      )

      expect(provider.exec.mock.calls[0]?.[0]).toMatchObject({
        outputFilter: { patterns: ['MIDDLE_MATCH'], contextLines: 0, ignoreCase: false },
      })
      expect(filtered.stdout).toBe('MIDDLE_MATCH keeps this line')
      expect(filtered.stdout).not.toContain('truncated')
      expect(filtered).toMatchObject({
        exitCode: 0,
        outputFile: 'C:\\temp\\command-output\\filter-before-truncation.txt',
        outputFilter: { matchedLines: 1, keptLines: 1, totalLines: 6000 },
      })
      const text = await toModelOutput(tools.code_execution, filtered)
      expect((text as { value: string }).value).toContain(
        'Output filter applied (patterns: "MIDDLE_MATCH"; no context lines; case-sensitive): showing 1 of 6000 lines; 1 matched.'
      )
      expect((text as { value: string }).value).toContain('The full output capture is unfiltered.')

      // Control: the same stream without a filter is cut, and the middle match disappears.
      const unfiltered = await tool.execute(
        { code: 'process.stdout.write("x")' },
        { toolCallId: 'tool-filter-control' }
      )
      expect(unfiltered.stdout.length).toBeLessThan(raw.length)
      expect(unfiltered.stdout).toContain('truncated')
      expect(unfiltered.stdout).not.toContain('MIDDLE_MATCH')
      expect(unfiltered).not.toHaveProperty('outputFilter')
    })

    test('does not re-filter text the executor already filtered, and keeps its counts', async () => {
      const provider = createMockProvider()
      provider.exec.mockResolvedValue({
        stdout: 'KEEP_ME line',
        stderr: '',
        exitCode: 3,
        outputFile: 'C:\\temp\\command-output\\executor-filtered.txt',
        outputFilter: {
          patterns: ['KEEP_ME'],
          contextLines: 0,
          ignoreCase: false,
          matchedLines: 1,
          keptLines: 1,
          totalLines: 9000,
        },
      })
      const { tool } = execTool(provider)

      const result = await tool.execute(
        { code: 'process.stdout.write("x")', output_filter: { patterns: ['KEEP_ME'] } },
        { toolCallId: 'tool-executor-filtered' }
      )

      expect(result).toMatchObject({
        exitCode: 3,
        stdout: 'KEEP_ME line',
        outputFile: 'C:\\temp\\command-output\\executor-filtered.txt',
        outputFilter: { matchedLines: 1, keptLines: 1, totalLines: 9000 },
      })
    })

    test('filters locally when the executor ignored the parameter, keeping lines verbatim with context', async () => {
      const provider = createMockProvider()
      provider.exec.mockResolvedValue({ stdout: 'header\nFaIlure here\ntrailer', stderr: '', exitCode: 0 })
      const { tool } = execTool(provider)

      const result = await tool.execute(
        {
          code: 'process.stdout.write("x")',
          output_filter: { patterns: ['failure'], context_lines: 1, ignore_case: true },
        },
        { toolCallId: 'tool-local-filter' }
      )

      expect(provider.exec.mock.calls[0]?.[0]).toMatchObject({
        outputFilter: { patterns: ['failure'], contextLines: 1, ignoreCase: true },
      })
      expect(result.stdout).toBe('header\nFaIlure here\ntrailer')
      expect(result).toMatchObject({
        exitCode: 0,
        outputFilter: { matchedLines: 1, keptLines: 3, totalLines: 3, ignoreCase: true },
      })
      // Nothing was dropped and the executor created no capture, so no capture path appears.
      expect(result).not.toHaveProperty('outputFile')
    })

    test('states clearly when the filter matched nothing and the capture stays the fallback', async () => {
      const provider = createMockProvider()
      provider.exec.mockResolvedValue({
        stdout: 'noise one\nnoise two',
        stderr: '',
        exitCode: 0,
        outputFile: 'C:\\temp\\command-output\\no-match.txt',
      })
      const { tool, tools } = execTool(provider)

      const result = await tool.execute(
        { code: 'process.stdout.write("x")', output_filter: { patterns: ['ZZ_NOT_PRESENT'] } },
        { toolCallId: 'tool-filter-no-match' }
      )

      expect(result).toMatchObject({
        stdout: '',
        stderr: '',
        exitCode: 0,
        outputFile: 'C:\\temp\\command-output\\no-match.txt',
        outputFilter: { matchedLines: 0, keptLines: 0, totalLines: 2 },
      })
      const text = await toModelOutput(tools.code_execution, result)
      expect((text as { value: string }).value).toContain('Exit code: 0')
      expect((text as { value: string }).value).toContain('(no output)')
      expect((text as { value: string }).value).toContain('none of the 2 output lines matched')
      expect((text as { value: string }).value).toContain('The full output capture is unfiltered.')
    })

    test('rejects an invalid filter before any sandbox work', async () => {
      const provider = createMockProvider()
      const { tool } = execTool(provider)

      await expect(
        tool.execute({ code: 'console.log(1)', output_filter: { patterns: [''] } }, { toolCallId: 'tool-bad-pattern' })
      ).rejects.toThrow('output_filter.patterns must be non-empty literal substrings')
      await expect(
        tool.execute(
          { code: 'console.log(1)', output_filter: { patterns: ['ok'], context_lines: 9 } },
          { toolCallId: 'tool-bad-context' }
        )
      ).rejects.toThrow('output_filter.context_lines must be an integer from 0 to 5')

      expect(provider.init).not.toHaveBeenCalled()
      expect(provider.exec).not.toHaveBeenCalled()
    })

    test('behaves exactly as before when output_filter is omitted', async () => {
      const provider = createMockProvider()
      provider.exec.mockResolvedValue({ stdout: 'plain output', stderr: 'plain warning', exitCode: 0 })
      const { tool, tools } = execTool(provider)

      const result = await tool.execute({ code: 'console.log(1)' }, { toolCallId: 'tool-omitted-filter' })

      expect(provider.exec.mock.calls[0]?.[0]).not.toHaveProperty('outputFilter')
      expect(result).toMatchObject({ stdout: 'plain output', stderr: 'plain warning' })
      expect(result).not.toHaveProperty('outputFilter')
      const text = await toModelOutput(tools.code_execution, result)
      expect((text as { value: string }).value).not.toContain('Output filter')
    })

    test('documents output_filter in the model-facing schema', async () => {
      const provider = createMockProvider()
      const { tool } = execTool(provider)
      expect(tool.description).toContain('output_filter')

      const schema = asSchema(tool.inputSchema)
      const jsonSchema = await schema.jsonSchema
      const filterSchema = JSON.stringify(jsonSchema.properties?.output_filter)
      expect(jsonSchema.properties?.output_filter).toMatchObject({ type: 'object', required: ['patterns'] })
      expect(filterSchema).toContain('Literal substrings, not regular expressions')
      expect(filterSchema).toContain('before truncation')
      expect(filterSchema).toContain('like grep -C')

      const cases: Array<[Record<string, unknown>, boolean]> = [
        [{ code: 'x', output_filter: { patterns: ['a', 'b'], context_lines: 2, ignore_case: true } }, true],
        [{ code: 'x', output_filter: { patterns: ['a'] } }, true],
        [{ code: 'x', output_filter: {} }, false],
        [{ code: 'x', output_filter: { patterns: [] } }, false],
        [{ code: 'x', output_filter: { patterns: ['a'], context_lines: 6 } }, false],
        [{ code: 'x', output_filter: { patterns: ['a'], regex: true } }, false],
        [{ code: 'x', output_filter: { patterns: ['x'.repeat(201)] } }, false],
      ]
      for (const [input, valid] of cases) {
        expect((await schema.validate?.(input))?.success).toBe(valid)
      }
    })
  })

  describe('create_download', () => {
    const getTool = (provider: ReturnType<typeof createMockProvider>) => {
      const { tools } = buildCodeExecutionTools({ sessionId: 'test-session', files: [], provider })
      return tools.create_download as {
        execute: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
    }

    test('persists the file and returns a download (local provider)', async () => {
      mockProvider.persistArtifact.mockResolvedValue({ success: true, artifactPath: '/durable/report.pdf' })

      const result = await getTool(mockProvider).execute({ file_path: 'report.pdf', display_name: 'Report' }, {})

      expect(mockProvider.init).toHaveBeenCalledWith('test-session')
      expect(mockProvider.persistArtifact).toHaveBeenCalledWith('report.pdf', 'Report')
      expect(mockProvider.exec).not.toHaveBeenCalled()
      expect(result).toMatchObject({ downloadable: true, file_path: '/durable/report.pdf', display_name: 'Report' })
    })

    test('maps download metadata to readable model text', async () => {
      const tool = getTool(mockProvider)

      await expect(
        toModelOutput(tool, { downloadable: true, file_path: '/durable/report.pdf', display_name: 'Report' })
      ).resolves.toEqual({
        type: 'text',
        value: 'Status: download ready\nName: Report\nPath: /durable/report.pdf',
      })
    })

    test('reports an error to the model when persisting fails (local provider)', async () => {
      mockProvider.persistArtifact.mockResolvedValue({
        success: false,
        error: 'Access denied: path is outside the sandbox',
      })

      const result = await getTool(mockProvider).execute({ file_path: '/tmp/report.pdf', display_name: 'Report' }, {})

      expect(result.downloadable).toBeUndefined()
      expect(result.error).toMatch(/outside the sandbox/i)
      expect(mockProvider.exec).not.toHaveBeenCalled()
    })

    test('falls back to the sandbox path when persistence is unsupported (cloud provider)', async () => {
      const cloud = createMockProvider()
      cloud.type = 'cloud' as const
      cloud.exec.mockResolvedValue({ stdout: '/work/report.pdf\n', stderr: '', exitCode: 0 })
      cloud.persistArtifact.mockResolvedValue({ success: false, error: 'Cloud sandbox not yet implemented' })

      const result = await getTool(cloud).execute({ file_path: 'report.pdf', display_name: 'Report' }, {})

      expect(result).toMatchObject({ downloadable: true, file_path: '/work/report.pdf', provider_type: 'cloud' })
      expect(cloud.exec).toHaveBeenCalledWith(expect.objectContaining({ language: 'node' }))
    })

    test('returns file-not-found from local persistence without invoking a shell', async () => {
      mockProvider.persistArtifact.mockResolvedValue({ success: false, error: 'File not found: missing.pdf' })

      const result = await getTool(mockProvider).execute({ file_path: 'missing.pdf', display_name: 'X' }, {})

      expect(result.error).toMatch(/file not found/i)
      expect(mockProvider.persistArtifact).toHaveBeenCalled()
      expect(mockProvider.exec).not.toHaveBeenCalled()
    })
  })
})

test('reserved virtual paths cannot reach standalone filesystem readers or downloads', async () => {
  const provider = createMockProvider()
  const { tools } = buildCodeExecutionTools({ sessionId: 'virtual', files: [], provider })
  for (const name of ['read_file', 'create_download']) {
    expect(
      await tools[name].execute(
        { file_path: '/__chatbox__/files/unknown', display_name: 'file' },
        { toolCallId: 'v', messages: [] }
      )
    ).toMatchObject({ error: expect.stringContaining('virtual path') })
  }
  expect(provider.readFileOut).not.toHaveBeenCalled()
  expect(provider.persistArtifact).not.toHaveBeenCalled()
  expect(provider.exec).not.toHaveBeenCalled()
})
