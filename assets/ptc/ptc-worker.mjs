/**
 * Programmatic Tool Calling worker.
 *
 * Runs untrusted model-authored JavaScript in a node:vm realm inside its OWN
 * operating-system process, so the parent (Electron main) can enforce hard
 * deadlines, memory limits and cancellation by killing the process, including
 * programs stuck in a synchronous infinite loop.
 *
 * This file is deliberately plain ESM with zero build step and zero imports
 * beyond node built-ins: it is shipped verbatim via extraResources (assets/**)
 * and spawned with ELECTRON_RUN_AS_NODE=1, so it must survive app.asar
 * packaging untouched. The VM core is exported for tests; the stdin/stdout
 * message loop only runs when the file is executed directly.
 *
 * Wire protocol (one JSON object per line):
 *   parent -> worker: { type: 'run', executionId, code, config? }
 *   parent -> worker: { type: 'bridge-response', callIndex, response }
 *   parent -> worker: { type: 'bridge-resume', callIndex, response }
 *   worker -> parent: { type: 'ready' }
 *   worker -> parent: { type: 'log', line }
 *   worker -> parent: { type: 'bridge-request', callIndex, tool, input }
 *   worker -> parent: { type: 'suspended', callIndex, paused }
 *   worker -> parent: { type: 'resumed', callIndex }
 *   worker -> parent: { type: 'outcome', outcome }
 *
 * A bridge response carrying `paused` suspends the in-flight tool call WITHOUT
 * resolving it: the program stays parked inside the VM and continues from the
 * exact instruction when the matching bridge-resume arrives. Completed tool
 * calls are never replayed.
 */

import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

export const PTC_LIMITS = {
  maxBridgeCalls: 200,
  maxBridgeResultChars: 200_000,
  maxResultChars: 50_000,
  maxConsoleChars: 20_000,
}

/** vm-side setup: builds the three tool functions and the console shim in the guest realm. */
const PTC_SETUP_SCRIPT = `
(function () {
  const dispatch = globalThis.__ptcDispatch;
  const logLine = globalThis.__ptcLog;
  delete globalThis.__ptcDispatch;
  delete globalThis.__ptcLog;

  const state = { count: 0 };

  function formatArg(value) {
    if (typeof value === 'string') return value;
    try {
      const json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  }

  globalThis.console = {
    log: (...args) => logLine('log', args.map(formatArg).join(' ')),
    info: (...args) => logLine('info', args.map(formatArg).join(' ')),
    warn: (...args) => logLine('warn', args.map(formatArg).join(' ')),
    error: (...args) => logLine('error', args.map(formatArg).join(' ')),
    debug: (...args) => logLine('debug', args.map(formatArg).join(' ')),
  };

  function makeTool(name) {
    return async function (input) {
      const callIndex = state.count++;
      const raw = await dispatch(callIndex, name, input);
      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch {
        throw new Error('PTC bridge returned malformed data for ' + name);
      }
      if (envelope.ok !== true) {
        throw new Error(envelope.error || ('tool ' + name + ' failed'));
      }
      return envelope.result;
    };
  }

  globalThis.read_file = makeTool('read_file');
  globalThis.search_files = makeTool('search_files');
  globalThis.run_command = makeTool('run_command');
})()
`

function safeStringify(value) {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    const json = JSON.stringify(value)
    return json === undefined ? String(value) : json
  } catch {
    return String(value)
  }
}

function truncate(text, limit) {
  if (text.length <= limit) return { text, truncated: false }
  const marker = `\n... [truncated ${text.length - limit} characters] ...\n`
  if (limit <= marker.length) return { text: marker.slice(0, limit), truncated: true }
  const head = Math.ceil((limit - marker.length) / 2)
  const tail = Math.floor((limit - marker.length) / 2)
  return { text: `${text.slice(0, head)}${marker}${text.slice(-tail)}`, truncated: true }
}

/**
 * Start one program in an isolated realm. Transport-only: `send` delivers a
 * worker message to the parent, and `handleMessage` feeds parent messages in.
 * The returned `done` promise settles with the final outcome; suspensions keep
 * it pending while the program is parked at an approval boundary.
 */
export function startPtcProgram({ code, config = {}, send }) {
  const limits = { ...PTC_LIMITS, ...config }
  const startedAt = Date.now()
  const consoleChunks = []
  let consoleChars = 0
  let bridgeCalls = 0
  let finished = false

  // One pending resolver per in-flight bridge call. A paused call keeps its
  // resolver parked until the parent delivers the bridge-resume response.
  const pendingBridges = new Map()
  let dispatchReject = null

  const usage = () => ({
    bridgeCalls,
    consoleChars,
    durationMs: Date.now() - startedAt,
  })

  const finish = (outcome) => {
    if (finished) return
    finished = true
    const boundedConsole = truncate(consoleChunks.join('\n'), limits.maxConsoleChars)
    send({
      type: 'outcome',
      outcome: {
        ...outcome,
        consoleOutput: boundedConsole.text,
        consoleTruncated: boundedConsole.truncated,
        usage: usage(),
      },
    })
  }

  const hostDispatch = (callIndex, tool, input) =>
    new Promise((resolve, reject) => {
      if (bridgeCalls >= limits.maxBridgeCalls) {
        reject(new Error(`PTC limit reached: at most ${limits.maxBridgeCalls} tool calls per execution`))
        return
      }
      bridgeCalls += 1
      pendingBridges.set(callIndex, resolve)
      dispatchReject = reject
      send({ type: 'bridge-request', callIndex, tool, input })
    })

  const hostLog = (kind, text) => {
    const line = `[console.${kind}] ${text}`
    consoleChars += line.length
    consoleChunks.push(line)
  }

  const boundedJson = (response, callIndex) => {
    let json = JSON.stringify(response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error })
    if (json.length > limits.maxBridgeResultChars) {
      const bounded = truncate(
        JSON.stringify(response.ok ? response.result : response.error),
        limits.maxBridgeResultChars
      )
      send({ type: 'log', line: `bridge #${callIndex} result bounded to ${limits.maxBridgeResultChars} chars` })
      json = JSON.stringify(response.ok ? { ok: true, result: bounded.text } : { ok: false, error: bounded.text })
    }
    return JSON.parse(json)
  }

  const handleMessage = (message) => {
    if (finished) return
    if (message?.type === 'bridge-response') {
      const { callIndex, response } = message
      const resolve = pendingBridges.get(callIndex)
      if (!resolve) return
      if (response?.paused) {
        // Park the call: keep the resolver, tell the parent the execution is
        // suspended, and stay alive until bridge-resume delivers the outcome.
        send({ type: 'suspended', callIndex, paused: response.paused })
        send({ type: 'log', line: `bridge #${callIndex} suspended for approval: ${response.paused.name}` })
        return
      }
      pendingBridges.delete(callIndex)
      resolve(boundedJson(response, callIndex))
      return
    }
    if (message?.type === 'bridge-resume') {
      const { callIndex, response } = message
      const resolve = pendingBridges.get(callIndex)
      if (!resolve) return
      pendingBridges.delete(callIndex)
      send({ type: 'resumed', callIndex })
      send({ type: 'log', line: `bridge #${callIndex} resumed` })
      resolve(boundedJson(response, callIndex))
      return
    }
    if (message?.type === 'cancel') {
      // Cooperative stop: reject whatever is in flight. A hard kill from the
      // parent covers synchronous loops; this path handles graceful cases.
      if (dispatchReject) dispatchReject(new Error('PTC execution cancelled'))
      finish({ status: 'cancelled' })
    }
  }

  // Isolated realm: no require, process, fs, network, or eval. codeGeneration
  // is disabled so neither the program nor a .constructor chain can compile
  // host-realm functions.
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } })
  const guestGlobals = context
  guestGlobals.__ptcDispatch = (callIndex, tool, input) =>
    hostDispatch(callIndex, tool, input).then(
      (envelope) => JSON.stringify(envelope),
      (error) => JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })
    )
  guestGlobals.__ptcLog = hostLog

  const done = (async () => {
    try {
      vm.runInContext(PTC_SETUP_SCRIPT, context, { filename: 'ptc-setup.js' })
      const program = vm.runInContext(`(async function () {\n${code}\n})()`, context, {
        filename: 'ptc-program.js',
      })
      const value = await program
      if (finished) return
      const serialized = truncate(safeStringify(value), limits.maxResultChars)
      send({ type: 'log', line: `completed: result=${serialized.text.length} chars bridgeCalls=${bridgeCalls}` })
      finish({
        status: 'completed',
        result: serialized.text,
        resultTruncated: serialized.truncated,
      })
    } catch (error) {
      if (finished) return
      const message = error instanceof Error ? error.message : String(error)
      send({ type: 'log', line: `error: ${message}` })
      finish({ status: 'error', error: message })
    }
  })()

  return { done, handleMessage }
}

// ---- stdio entry point (only when executed directly) ----

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  let buffer = ''
  let current = null

  const writeMessage = (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        writeMessage({ type: 'log', line: `ignored malformed parent message: ${line.slice(0, 200)}` })
        continue
      }
      if (message?.type === 'run' && !current) {
        current = startPtcProgram({ code: String(message.code ?? ''), config: message.config ?? {}, send: writeMessage })
        writeMessage({ type: 'ready' })
        continue
      }
      current?.handleMessage(message)
    }
  })
  // Parent gone (killed or crashed): exit instead of lingering.
  process.stdin.on('end', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
}