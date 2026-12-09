import type { ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { UserExecApprovalPausedError } from '@/packages/user-exec-approval'
import { buildJudgeBridgeTools, buildJudgeToolset, wrapReadOnlyTool } from './judge-tools'

function stubInner(execute: (input: unknown, options: unknown) => Promise<unknown>): ToolSet[string] {
  return {
    description: 'stub',
    execute: execute as ToolSet[string]['execute'],
  } as ToolSet[string]
}

const emptyOutcome = {
  status: 'completed' as const,
  result: '""',
  resultTruncated: false,
  consoleOutput: '',
  consoleTruncated: false,
  usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
}

describe('buildJudgeToolset', () => {
  it('exposes exactly one read-only run_program tool', () => {
    const { tools, description } = buildJudgeToolset({
      context: {
        sessionId: 's',
        exec: async () => emptyOutcome,
        attach: async () => emptyOutcome,
        onBridgeRequest: () => () => {},
        sendBridgeResponse: () => {},
        sendBridgeResume: () => {},
      },
      tools: { read_file: stubInner(async () => ({ content: '' })) },
    })
    expect(Object.keys(tools)).toEqual(['run_program'])
    expect(description).toContain('Judge Mode')
    expect(description).toContain('read-only')
  })

  it('omits inner tools that are not registered', () => {
    // Only run_command present: the toolset still builds, missing PTC tools get
    // fail-closed Judge-mode denials, and the Judge surface stays run_program.
    const { tools, description } = buildJudgeToolset({
      context: {
        sessionId: 's',
        exec: async () => emptyOutcome,
        attach: async () => emptyOutcome,
        onBridgeRequest: () => () => {},
        sendBridgeResponse: () => {},
        sendBridgeResume: () => {},
      },
      tools: { run_command: stubInner(async () => ({ success: true })) },
    })
    expect(Object.keys(tools)).toEqual(['run_program'])
    // The contract must not promise capabilities the toolset lacks.
    expect(description).toContain('`read_file` is unavailable in Judge mode')
    expect(description).toContain('`run_command` only accepts commands')
  })

  it('discloses the granted workspace roots in the read-only contract', () => {
    const { description } = buildJudgeToolset({
      context: {
        sessionId: 's',
        exec: async () => emptyOutcome,
        attach: async () => emptyOutcome,
        onBridgeRequest: () => () => {},
        sendBridgeResponse: () => {},
        sendBridgeResume: () => {},
      },
      tools: { read_file: stubInner(async () => ({ content: '' })) },
      workspaceRoots: ['H:\\Lumina Chat', 'H:\\Lumina-workdir'],
    })
    // Regression: live Judge runs never saw the granted roots and burned every
    // call probing C:\ and D:\ locations instead of the real workspace.
    expect(description).toContain('H:\\Lumina Chat, H:\\Lumina-workdir')
    expect(description).toContain('absolute paths under these roots')
  })

  it('states the denial explicitly when no workspace roots are granted', () => {
    const { description } = buildJudgeToolset({
      context: {
        sessionId: 's',
        exec: async () => emptyOutcome,
        attach: async () => emptyOutcome,
        onBridgeRequest: () => () => {},
        sendBridgeResponse: () => {},
        sendBridgeResume: () => {},
      },
      tools: { read_file: stubInner(async () => ({ content: '' })) },
      workspaceRoots: [],
    })
    expect(description).toContain('No workspace roots are authorized')
    expect(description).not.toContain('Authorized workspace roots')
  })
})

describe('buildJudgeBridgeTools', () => {
  it('registers fail-closed denials for every PTC tool the toolset lacks', async () => {
    // Regression: the desktop Judge toolset ships no run_command, while the
    // shared PTC description promises it; Judge programs called run_command
    // and hit the bridge's generic "tool run_command is not available".
    const inner = buildJudgeBridgeTools({ run_command: stubInner(async () => ({ success: true })) })
    expect(Object.keys(inner).sort()).toEqual(['read_file', 'run_command', 'search_files'])
    const denied = await inner.read_file!.execute!({ file_path: 'a.ts' }, {} as never)
    expect(denied).toMatchObject({ error: expect.stringContaining('unavailable in Judge mode') })
    const deniedSearch = await inner.search_files!.execute!({ path: '.', query: 'x' }, {} as never)
    expect(deniedSearch).toMatchObject({ error: expect.stringContaining('unavailable in Judge mode') })
  })

  it('passes registered tools through the read-only wrapper untouched', async () => {
    const execute = vi.fn(async () => ({ content: 'data' }))
    const inner = buildJudgeBridgeTools({ read_file: stubInner(execute) })
    const result = await inner.read_file!.execute!({ file_path: 'a.ts' }, {} as never)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ content: 'data' })
  })
})

describe('wrapReadOnlyTool', () => {
  it('passes read_file calls through untouched', async () => {
    const execute = vi.fn(async () => ({ content: 'data' }))
    const wrapped = wrapReadOnlyTool('read_file', execute)
    const result = await wrapped({ file_path: 'a.ts' }, {})
    expect(execute).toHaveBeenCalledWith({ file_path: 'a.ts' }, {})
    expect(result).toEqual({ content: 'data' })
  })

  it('passes search_files calls through untouched', async () => {
    const execute = vi.fn(async () => ({ content: 'hits' }))
    const wrapped = wrapReadOnlyTool('search_files', execute)
    const result = await wrapped({ path: 'src', query: 'foo' }, {})
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ content: 'hits' })
  })

  it('denies unsafe run_command without calling the real execute', async () => {
    const execute = vi.fn(async () => ({ success: true }))
    const classify = (command: string) =>
      command.includes('Remove-Item') ? { allowed: false, reason: 'mutation denied' } : { allowed: true }
    const wrapped = wrapReadOnlyTool('run_command', execute, classify)
    const denied = await wrapped({ command: 'Remove-Item x' }, {})
    expect(execute).not.toHaveBeenCalled()
    expect(denied).toMatchObject({ error: expect.stringContaining('mutation denied') })
    const allowed = await wrapped({ command: 'Get-Content x' }, {})
    expect(execute).toHaveBeenCalledTimes(1)
    expect(allowed).toEqual({ success: true })
  })

  it('denies run_command when no policy is configured (fail-closed)', async () => {
    const execute = vi.fn(async () => ({ success: true }))
    const wrapped = wrapReadOnlyTool('run_command', execute)
    const result = await wrapped({ command: 'Get-Content x' }, {})
    expect(execute).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: expect.stringContaining('read-only') })
  })

  it('denies malformed run_command input', async () => {
    const execute = vi.fn(async () => ({ success: true }))
    const wrapped = wrapReadOnlyTool('run_command', execute, () => ({ allowed: true }))
    const result = await wrapped('not-an-object', {})
    expect(execute).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: expect.any(String) })
  })

  it('converts approval-pause throws into error data so programs continue', async () => {
    const execute = vi.fn(async () => {
      throw new UserExecApprovalPausedError('inner-1', 'dangerous command')
    })
    const wrapped = wrapReadOnlyTool('run_command', execute, () => ({ allowed: true }))
    const result = await wrapped({ command: 'Get-Content x' }, {})
    expect(result).toMatchObject({ error: expect.stringContaining('approval') })
  })

  it('denies paused data surfaced by inner tools', async () => {
    const execute = vi.fn(async () => ({ paused: { callId: 'x' } }))
    const wrapped = wrapReadOnlyTool('read_file', execute)
    const result = await wrapped({ file_path: 'a.ts' }, {})
    expect(result).toMatchObject({ error: expect.stringContaining('approval') })
  })

  it('converts ordinary inner errors into error data', async () => {
    const execute = vi.fn(async () => {
      throw new Error('ENOENT')
    })
    const wrapped = wrapReadOnlyTool('read_file', execute)
    const result = await wrapped({ file_path: 'missing' }, {})
    expect(result).toEqual({ error: 'ENOENT' })
  })
})