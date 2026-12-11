/**
 * Cross-process supervisor tests. These spawn the real worker script under the
 * current Node (vitest) runtime and exercise the hard guarantees: SIGKILL on a
 * synchronous infinite loop, V8 heap enforcement, approval-boundary suspension
 * without replay, and cancellation.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { PtcBridgeResponse } from '../../shared/ptc/protocol'
import { type PtcExecutionLogLike, PtcSupervisor, type PtcSupervisorHooks } from './ptc-supervisor'

const WORKER_PATH = path.resolve(__dirname, '../../../assets/ptc/ptc-worker.mjs')

const tempRoot = mkdtempSync(path.join(tmpdir(), 'ptc-supervisor-test-'))
afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

let logCounter = 0
function createMemoryLog(): PtcExecutionLogLike {
  const lines: string[] = []
  logCounter += 1
  return {
    path: path.join(tempRoot, `log-${logCounter}.txt`),
    append: (line: string) => lines.push(line),
  }
}

function createSupervisor(): PtcSupervisor {
  return new PtcSupervisor({
    resolveWorkerPath: () => WORKER_PATH,
    createLog: () => createMemoryLog(),
  })
}

function bridgeHooks(onRequest: PtcSupervisorHooks['onBridgeRequest']): PtcSupervisorHooks {
  return { onBridgeRequest: onRequest }
}

describe('PtcSupervisor (real worker processes)', () => {
  it('SIGKILLs a synchronous infinite loop when the active deadline expires', async () => {
    const supervisor = createSupervisor()
    const started = Date.now()
    const result = await supervisor.start(
      { executionId: 'exec-sync-loop', toolCallId: 'tc-1', code: 'while (true) { }', timeoutMs: 500 },
      bridgeHooks(() => {})
    )
    expect(result.status).toBe('cancelled')
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(supervisor.activeCount).toBe(0)
  }, 20_000)

  it('reports out-of-memory worker exits as errors', async () => {
    const supervisor = createSupervisor()
    const result = await supervisor.start(
      {
        executionId: 'exec-oom',
        toolCallId: 'tc-2',
        code: `
          const chunks = [];
          while (true) {
            chunks.push(new Array(2_000_000).fill('x'.repeat(100)));
          }
        `,
      },
      bridgeHooks(() => {})
    )
    expect(result.status).toBe('error')
    expect(supervisor.activeCount).toBe(0)
  }, 60_000)

  it('suspends at an approval boundary and resumes without replaying completed calls', async () => {
    const requests: Array<{ callId: string; callIndex: number; tool: string; input: unknown }> = []
    const supervisor = createSupervisor()
    const startPromise = supervisor.start(
      {
        executionId: 'exec-suspend',
        toolCallId: 'tc-3',
        code: `
          const first = await read_file({ file_path: 'a.txt' });
          const second = await run_command({ command: 'git push' });
          return [first.content, second.stdout];
        `,
      },
      bridgeHooks((request) => {
        requests.push(request)
        if (request.callIndex === 0) {
          supervisor.respondBridge(request.callId, {
            callId: request.callId,
            ok: true,
            result: { content: 'first-ok' },
          })
        } else if (request.callIndex === 1) {
          // The second call needs user approval: answer with a pause.
          supervisor.respondBridge(request.callId, {
            callId: request.callId,
            ok: false,
            error: 'approval required',
            paused: {
              name: 'UserExecApprovalPausedError',
              callId: request.callId,
              callIndex: 1,
              tool: 'run_command',
              inputJson: JSON.stringify(request.input),
              command: 'git push',
            },
          })
        }
      })
    )

    const startResult = await startPromise
    expect(startResult.status).toBe('paused')
    if (startResult.status !== 'paused') return
    const paused = startResult.paused
    expect(paused.tool).toBe('run_command')
    expect(paused.callId).toBe(`exec-suspend#${paused.callIndex}`)

    // Attach, then deliver the approved result for the parked call.
    const attached = supervisor.attach('exec-suspend')
    supervisor.resumeBridgedCall(paused.callId, {
      callId: paused.callId,
      ok: true,
      result: { stdout: 'pushed' },
    })
    const outcome = await attached
    expect(outcome.status).toBe('completed')
    if (outcome.status !== 'completed') return
    expect(outcome.usage.bridgeCalls).toBe(2)
    expect(JSON.parse(outcome.result)).toEqual(['first-ok', 'pushed'])
    // No third call: completed work was never replayed.
    expect(requests).toHaveLength(2)
    expect(supervisor.activeCount).toBe(0)
  }, 30_000)

  it('cancels a suspended execution by killing the worker', async () => {
    const supervisor = createSupervisor()
    const startPromise = supervisor.start(
      {
        executionId: 'exec-cancel',
        toolCallId: 'tc-4',
        code: `
          await run_command({ command: 'sleep 1000' });
          return 'never';
        `,
      },
      bridgeHooks((request) => {
        if (request.callIndex === 0) {
          // Pause immediately so the execution suspends.
          supervisor.respondBridge(request.callId, {
            callId: request.callId,
            ok: false,
            error: 'approval required',
            paused: {
              callId: request.callId,
              name: 'UserExecApprovalPausedError',
              callIndex: 0,
              tool: 'run_command',
              inputJson: '{}',
            },
          })
        }
      })
    )
    const startResult = await startPromise
    expect(startResult.status).toBe('paused')

    const attached = supervisor.attach('exec-cancel')
    expect(supervisor.cancel('exec-cancel')).toBe(true)
    const outcome = await attached
    expect(outcome.status).toBe('cancelled')
    expect(supervisor.activeCount).toBe(0)
  }, 30_000)

  it('writes an execution log to disk through the default log factory', async () => {
    const { configurePtcLogRoot } = await import('./ptc-log')
    configurePtcLogRoot(tempRoot)
    const supervisor = new PtcSupervisor({ resolveWorkerPath: () => WORKER_PATH })
    const result = await supervisor.start(
      { executionId: 'exec-default-log', toolCallId: 'tc-log-1', code: "return 'logged';" },
      bridgeHooks(() => {})
    )
    expect(result.status).toBe('completed')
    if (result.status !== 'completed' || !result.logPath) return
    const { existsSync, readFileSync } = await import('node:fs')
    expect(existsSync(result.logPath)).toBe(true)
    const content = readFileSync(result.logPath, 'utf8')
    expect(content).toContain('# PTC execution exec-default-log')
    expect(content).toContain("return 'logged';")
    expect(content).toContain('## outcome completed')
  }, 30_000)

  it('reports an attach on an unknown execution as an error without throwing', async () => {
    const supervisor = createSupervisor()
    const outcome = await supervisor.attach('exec-does-not-exist')
    expect(outcome.status).toBe('error')
  })

  it('drops responses for unknown call ids', async () => {
    const supervisor = createSupervisor()
    expect(supervisor.respondBridge('nope#0', { callId: 'nope#0', ok: true, result: null } as PtcBridgeResponse)).toBe(
      false
    )
    expect(supervisor.resumeBridgedCall('nope#0', { callId: 'nope#0', ok: true, result: null })).toBe(false)
    expect(supervisor.cancel('nope')).toBe(false)
  })
})
