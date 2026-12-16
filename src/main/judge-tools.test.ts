// Slice 7h pass 2: main Judge toolset over the real PTC worker.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import type { ToolSet } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => 'C:\\lumina-mock-profile',
    getVersion: () => '0.0.0',
  },
  ipcMain: { handle: () => {} },
  BrowserWindow: class {},
  shell: { openExternal: async () => {} },
}))
import { buildMainJudgeToolset } from './judge-tools'
import { MainPtcHost } from './ptc/main-ptc-host'
import { type PtcExecutionLogLike, PtcSupervisor } from './sandbox/ptc-supervisor'

const workerPath = path.resolve(__dirname, '../../assets/ptc/ptc-worker.mjs')
let workspace: string
let outside: string
const cleanups: (() => void)[] = []

beforeEach(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'judge-ptc-'))
  workspace = path.join(base, 'workspace')
  outside = path.join(base, 'outside')
  mkdirSync(path.join(workspace, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(workspace, 'src', 'file.ts'), 'export const answer = 42\n')
  writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret\n')
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  rmSync(path.dirname(workspace), { recursive: true, force: true })
})

function safety(): SafetyLists {
  return {
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    protectedFolders: [],
    alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS],
  }
}

function setup() {
  let counter = 0
  const supervisor = new PtcSupervisor({
    resolveWorkerPath: () => workerPath,
    createLog: (): PtcExecutionLogLike => {
      counter += 1
      return { path: path.join(tmpdir(), `judge-ptc-log-${counter}.txt`), append: () => {} }
    },
  })
  cleanups.push(() => supervisor.killAll())
  const host = new MainPtcHost(supervisor)
  const roots = [workspace]
  let executionId: string | undefined
  const tools = buildMainJudgeToolset({
    sessionId: 'judge-session',
    toolCallId: 'call-1',
    roots,
    safety: safety(),
    host,
    onExecutionId: (id) => {
      executionId = id
    },
  }) as ToolSet
  const runProgram = tools.run_program!
  const run = async (code: string) =>
    (await (runProgram.execute as (input: unknown, options: unknown) => Promise<unknown>)(
      { code },
      { toolCallId: 'call-1' }
    )) as Record<string, unknown>
  return { run, host, supervisor, getExecutionId: () => executionId, tools }
}

describe('main Judge toolset (7h pass 2)', () => {
  it('exposes only run_program with the read-only contract and granted roots', () => {
    const { tools } = setup()
    expect(Object.keys(tools)).toEqual(['run_program'])
    expect(String(tools.run_program!.description)).toContain('Judge Mode (read-only)')
    expect(String(tools.run_program!.description)).toContain(workspace)
  })

  it('reads and searches inside the workspace and runs allowed verification commands', async () => {
    const { run, supervisor } = setup()
    const result = await run(
      `const f = await read_file({ file_path: 'src/file.ts' });\n` +
        `const s = await search_files({ path: 'src', query: 'answer' });\n` +
        `const c = await run_command({ command: "Get-Content src/file.ts" });\n` +
        `return f.content + '|' + (s.content.includes('answer') ? 'hit' : 'miss') + '|' + c.stdout;`
    )
    expect(result).toMatchObject({ status: 'completed' })
    expect(String(result.result)).toContain('export const answer = 42')
    expect(String(result.result)).toContain('|hit|')
    expect(supervisor.activeCount).toBe(0)
  }, 30_000)

  it('denies writes and commands outside the Judge classifier with no pause', async () => {
    const { run, host } = setup()
    const marker = path.join(workspace, 'marker.txt')
    const result = await run(
      `let out = '';\n` +
        `try { await run_command({ command: 'Set-Content -Path marker.txt -Value x' }) } catch (e) { out += 'deny1:' + e.message }\n` +
        `try { await run_command({ command: 'npm install' }) } catch (e) { out += '|deny2:' + e.message }\n` +
        `try { await run_command({ command: 'Get-Content src/file.ts > out.txt' }) } catch (e) { out += '|deny3:' + e.message }\n` +
        `return out;`
    )
    expect(result.status).toBe('completed')
    expect(String(result.result)).toContain('deny1:')
    expect(String(result.result)).toContain('|deny2:')
    expect(String(result.result)).toContain('|deny3:')
    expect(host.parkedCount).toBe(0)
    expect(() => readFileSync(marker, 'utf8')).toThrow()
  }, 30_000)

  it('denies reads and searches outside the durable workspace boundary', async () => {
    const { run, host } = setup()
    const result = await run(
      `let out = '';\n` +
        `try { await read_file({ file_path: ${JSON.stringify(path.join(outside, 'secret.txt'))} }) } catch (e) { out += 'outside:' + e.message }\n` +
        `try { await read_file({ file_path: ${JSON.stringify('../../outside/secret.txt')} }) } catch (e) { out += '|traversal:' + e.message }\n` +
        `try { await search_files({ path: ${JSON.stringify(outside)}, query: 'secret' }) } catch (e) { out += '|search:' + e.message }\n` +
        `try { await run_command({ command: 'Get-Content secret.txt', workdir: ${JSON.stringify(outside)} }) } catch (e) { out += '|cwd:' + e.message }\n` +
        `return out;`
    )
    expect(result.status).toBe('completed')
    expect(String(result.result)).toContain('outside:')
    expect(String(result.result)).toContain('|traversal:')
    expect(String(result.result)).toContain('|search:')
    expect(String(result.result)).toContain('|cwd:')
    expect(String(result.result)).not.toContain('outside-secret')
    expect(host.parkedCount).toBe(0)
  }, 30_000)
})
