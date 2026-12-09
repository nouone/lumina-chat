import { describe, expect, it } from 'vitest'
import { type PtcWorkerMessage, startPtcProgram } from '../../../assets/ptc/ptc-worker.mjs'

/** Collects worker messages and exposes a bridge driver for tests. */
function createWorkerHarness(code: string, config?: Record<string, unknown>) {
  const messages: PtcWorkerMessage[] = []
  const worker = startPtcProgram({
    code,
    ...(config ? { config } : {}),
    send: (message) => messages.push(message),
  })
  return {
    worker,
    messages,
    ofType: (type: string) => messages.filter((m) => m.type === type),
    lastOutcome: () =>
      (messages.find((m) => m.type === 'outcome') as { outcome?: Record<string, unknown> } | undefined)?.outcome,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Answer bridge requests as they appear, across microtask turns, until an outcome lands. */
async function drainBridgeRequests(
  h: ReturnType<typeof createWorkerHarness>,
  answer: (msg: PtcWorkerMessage) => void,
  maxRounds = 100
): Promise<void> {
  const answered = new Set<number>()
  for (let round = 0; round < maxRounds; round++) {
    let answeredThisRound = false
    for (const msg of h.messages) {
      if (msg.type !== 'bridge-request') continue
      const idx = Number(msg.callIndex)
      if (answered.has(idx)) continue
      answered.add(idx)
      answer(msg)
      answeredThisRound = true
    }
    if (h.lastOutcome()) return
    if (!answeredThisRound && h.ofType('suspended').length > 0) return
    await tick()
  }
}

describe('PTC worker VM core', () => {
  it('runs sequential dependent tool calls and returns only the final value', async () => {
    const requests: Array<{ tool: string; input: unknown }> = []
    const h = createWorkerHarness(`
      const file = await read_file({ file_path: 'notes.txt' });
      const lines = file.content.split('\\n');
      const hits = [];
      for (const line of lines) {
        if (line.includes('line')) hits.push(line.toUpperCase());
      }
      return hits;
    `)
    let resolved = false
    void h.worker.done.then(() => {
      resolved = true
    })
    await drainBridgeRequests(h, (msg) => {
      requests.push({ tool: String(msg.tool), input: msg.input })
      h.worker.handleMessage({
        type: 'bridge-response',
        callIndex: msg.callIndex,
        response: { callId: '', ok: true, result: { content: 'line1\nline2\nline3' } },
      })
    })
    await h.worker.done
    expect(resolved).toBe(true)
    expect(requests).toEqual([{ tool: 'read_file', input: { file_path: 'notes.txt' } }])
    const outcome = h.lastOutcome() as { status: string; result: string; usage: { bridgeCalls: number } }
    expect(outcome.status).toBe('completed')
    expect(JSON.parse(outcome.result)).toEqual(['LINE1', 'LINE2', 'LINE3'])
    expect(outcome.usage.bridgeCalls).toBe(1)
  })

  it('supports parallel execution with Promise.all and out-of-order answers', async () => {
    const h = createWorkerHarness(`
      const results = await Promise.all([
        search_files({ path: '.', query: 'alpha' }),
        search_files({ path: '.', query: 'beta' }),
        search_files({ path: '.', query: 'gamma' }),
      ]);
      return results.map((r) => r.index);
    `)
    // Answer in reverse order.
    for (const callIndex of [2, 1, 0]) {
      const request = h.messages.find((m) => m.type === 'bridge-request' && m.callIndex === callIndex)
      expect(request).toBeDefined()
      h.worker.handleMessage({
        type: 'bridge-response',
        callIndex,
        response: { callId: '', ok: true, result: { index: callIndex } },
      })
    }
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string }
    expect(outcome.status).toBe('completed')
    expect(JSON.parse(outcome.result)).toEqual([0, 1, 2])
  })

  it('supports conditional logic and error handling around failing tool calls', async () => {
    const h = createWorkerHarness(`
      const files = ['a.txt', 'missing.txt', 'b.txt'];
      const found = [];
      const missing = [];
      for (const file of files) {
        try {
          const result = await read_file({ file_path: file });
          found.push(result.content);
        } catch (error) {
          missing.push(error.message);
        }
      }
      return { found, missing };
    `)
    await drainBridgeRequests(h, (msg) => {
      const input = msg.input as { file_path: string }
      h.worker.handleMessage({
        type: 'bridge-response',
        callIndex: msg.callIndex,
        response:
          input.file_path === 'missing.txt'
            ? { callId: '', ok: false, error: 'File not found: missing.txt' }
            : { callId: '', ok: true, result: { content: `content of ${input.file_path}` } },
      })
    })
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string }
    expect(JSON.parse(outcome.result)).toEqual({
      found: ['content of a.txt', 'content of b.txt'],
      missing: ['File not found: missing.txt'],
    })
  })

  it('exposes no filesystem, network, module or eval access, and blocks constructor escapes', async () => {
    const h = createWorkerHarness(`
      const probe = async (factorySource) => {
        try {
          const factory = read_file.constructor(factorySource);
          return await factory();
        } catch {
          return 'blocked';
        }
      };
      let evalResult;
      try {
        evalResult = eval('1+1');
      } catch {
        evalResult = 'blocked';
      }
      return {
        requireType: typeof require,
        processType: typeof process,
        fetchType: typeof fetch,
        websocketType: typeof WebSocket,
        workerType: typeof Worker,
        evalResult,
        escapeResult: await probe('return typeof process'),
      };
    `)
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string }
    expect(outcome.status).toBe('completed')
    expect(JSON.parse(outcome.result)).toEqual({
      requireType: 'undefined',
      processType: 'undefined',
      fetchType: 'undefined',
      websocketType: 'undefined',
      workerType: 'undefined',
      evalResult: 'blocked',
      escapeResult: 'blocked',
    })
  })

  it('captures console output separately from the final result', async () => {
    const h = createWorkerHarness(`
      console.log('processing', { items: 2 });
      console.error('warn text');
      return 'done';
    `)
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string; consoleOutput: string }
    expect(outcome.result).toBe('done')
    expect(outcome.consoleOutput).toContain('[console.log] processing {"items":2}')
    expect(outcome.consoleOutput).toContain('[console.error] warn text')
  })

  it('enforces the bridge call limit', async () => {
    const h = createWorkerHarness(
      `
      let lastError = '';
      for (let i = 0; i < 400; i++) {
        try {
          await read_file({ file_path: 'x' });
        } catch (error) {
          lastError = error.message;
          break;
        }
      }
      return lastError;
    `,
      { maxBridgeCalls: 5 }
    )
    await drainBridgeRequests(h, (msg) => {
      h.worker.handleMessage({
        type: 'bridge-response',
        callIndex: msg.callIndex,
        response: { callId: '', ok: true, result: { n: 1 } },
      })
    })
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string; usage: { bridgeCalls: number } }
    expect(outcome.result).toContain('PTC limit reached')
    expect(outcome.usage.bridgeCalls).toBe(5)
  })

  it('truncates an oversized final result', async () => {
    const h = createWorkerHarness(`return 'x'.repeat(80000);`, { maxResultChars: 1000 })
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; resultTruncated: boolean; result: string }
    expect(outcome.resultTruncated).toBe(true)
    expect(outcome.result.length).toBeLessThanOrEqual(1000)
  })

  it('suspends at an approval boundary and resumes the parked call without replaying completed calls', async () => {
    const h = createWorkerHarness(`
      const first = await read_file({ file_path: 'a.txt' });
      const second = await run_command({ command: 'git push' });
      return [first.content, second.stdout];
    `)
    // Answer call 0 normally; pause call 1 so the worker parks.
    await drainBridgeRequests(h, (msg) => {
      if (Number(msg.callIndex) === 0) {
        h.worker.handleMessage({
          type: 'bridge-response',
          callIndex: msg.callIndex,
          response: { callId: '', ok: true, result: { content: 'first-ok' } },
        })
        return
      }
      h.worker.handleMessage({
        type: 'bridge-response',
        callIndex: msg.callIndex,
        response: {
          callId: '',
          ok: false,
          error: 'approval required',
          paused: { name: 'UserExecApprovalPausedError' },
        },
      })
    })
    expect(h.ofType('suspended')).toHaveLength(1)
    // The program must still be pending: no outcome yet.
    expect(h.lastOutcome()).toBeUndefined()
    // Resume the parked call with the approved result.
    h.worker.handleMessage({
      type: 'bridge-resume',
      callIndex: 1,
      response: { callId: '', ok: true, result: { stdout: 'pushed' } },
    })
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; result: string; usage: { bridgeCalls: number } }
    expect(outcome.status).toBe('completed')
    // Exactly two tool calls: nothing was replayed.
    expect(outcome.usage.bridgeCalls).toBe(2)
    expect(JSON.parse(outcome.result)).toEqual(['first-ok', 'pushed'])
  })

  it('reports program syntax errors as errors without touching the bridge', async () => {
    const h = createWorkerHarness('this is not ( valid javascript')
    await h.worker.done
    const outcome = h.lastOutcome() as { status: string; error: string }
    expect(outcome.status).toBe('error')
    expect(h.ofType('bridge-request')).toHaveLength(0)
  })
})
