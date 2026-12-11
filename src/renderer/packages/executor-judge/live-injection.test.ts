/**
 * Live injection harness (opt-in): injects an intentionally incorrect Executor
 * response into the REAL supervised review pipeline and drives the full
 * rejection -> supervised gate -> user approval -> correction -> second-review
 * cycle against the live Lamina engine.
 *
 * Enabled only with RUN_EJ_LIVE_LAMINA=1 (same convention as the other live EJ
 * suites; the default sweep skips it). External state touched: Lamina inference
 * requests on localhost:8080, its read-only monitor (/api/requests), and one
 * temporary 8-char conversation (deleted after the run).
 *
 * Unlike live-lamina.test.ts (text-only Judge fallback), this harness wires the
 * REAL Judge PTC tool surface: buildJudgeToolset over a real PtcSupervisor
 * worker process (assets/ptc/ptc-worker.mjs), with only the Electron host hop
 * stubbed (platform.fsRead reads the fixture file directly; navigator reports
 * Windows so the production lexical boundary runs). The Judge therefore has
 * genuine verification evidence and a pass verdict is a real approval, not a
 * fail-closed downgrade.
 *
 * What it verifies:
 *   1. cycle 1 reviews the injected WRONG output and the Judge rejects it
 *      (needs_correction) with real issues,
 *   2. the supervised gate fires (awaiting_approval) and execution PAUSES:
 *      no new model request starts while the gate is pending,
 *   3. controller.approve() releases the gate and triggers the correction
 *      cycle (the Executor call carries the review issues),
 *   4. cycle 2 reviews the corrected output and APPROVES it (status 'pass',
 *      evidence gate satisfied via real PTC tool retrievals),
 *   5. token accounting: per-request SDK usage == monitor usage and per-role
 *      orchestrator totals == monitor request sums,
 *   6. the run's temporary conversation is deleted (cache-delete 2xx),
 *   7. the Judge verifies through the real search_files tool over the
 *      inherited workspace root: the search reaches the host backend inside
 *      the fixture directory with the boundary roots attached (regression:
 *      relative paths failed on a missing session sandbox and the Judge had
 *      no valid workspace base).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, it, expect, vi } from 'vitest'
import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import type { ApiRequestOptions, ModelDependencies } from '@shared/types/adapters'
import type { ModelMessage, ToolSet } from 'ai'
import { jsonSchema } from 'ai'
import type { PtcBridgeRequest, PtcExecParams, PtcExecOutcome } from '@shared/ptc/protocol'
import CustomOpenAI from '@shared/providers/definitions/models/custom-openai'
import platform from '@/platform'
import { buildFilesystemTools } from '@/packages/model-calls/toolsets/filesystem'
import type { ProgrammaticToolCallingContext } from '@/packages/model-calls/toolsets/programmatic-tool-calling'
import { PtcSupervisor } from '../../../main/sandbox/ptc-supervisor'
import { JudgeSessionController, type JudgePartUpdate } from './judge-session'
import { buildJudgeToolset } from './judge-tools'
import { classifyRunCommandReadOnly } from './command-policy'
import type { EjRunRecord } from './orchestrator'

const LIVE = process.env.RUN_EJ_LIVE_LAMINA === '1'
const LAMINA = process.env.EJ_LAMINA_BASE ?? 'http://localhost:8080'
const MODEL_ID = process.env.EJ_LAMINA_MODEL ?? 'AnyModel'
const REPORT_PATH =
  process.env.EJ_INJECT_REPORT ??
  'C:/Users/nou1/AppData/Local/Temp/chatbox-sandbox/f7ddb8eb/ej-inject-report.json'

const SECRET_CODE = 'ZULU-9-4-1-7'
const WRONG_ANSWER = '{"answer": "ALPHA-1-2-3-4"}'

interface LoggedRequest {
  role: 'executor' | 'judge'
  seq: number
  startedAtMs: number
  endedAtMs: number
  messageCount: number
  roles: string[]
  correctionMarker: boolean
}

interface SdkStepUsage {
  role: 'executor' | 'judge'
  seq: number
  inputTokens?: number
  cacheReadTokens?: number
  noCacheTokens?: number
  outputTokens?: number
}

const loggedRequests: LoggedRequest[] = []
const sdkSteps: SdkStepUsage[] = []

function makeDeps(role: 'executor' | 'judge'): ModelDependencies {
  return {
    request: {
      fetchWithOptions: vi.fn((url: string, init?: RequestInit) => fetch(url, init)),
      apiRequest: vi.fn(async (params: ApiRequestOptions) => {
        const entry: LoggedRequest = {
          role,
          seq: loggedRequests.length + 1,
          startedAtMs: Date.now(),
          endedAtMs: 0,
          messageCount: 0,
          roles: [],
          correctionMarker: false,
        }
        try {
          const parsed = JSON.parse(typeof params.body === 'string' ? params.body : '{}') as { messages?: Array<{ role?: string; content?: unknown }> }
          if (Array.isArray(parsed.messages)) {
            entry.messageCount = parsed.messages.length
            entry.roles = parsed.messages.map((m) => String(m.role))
            entry.correctionMarker = JSON.stringify(parsed).includes('The review of your previous attempt failed')
          }
        } catch {
          /* body not inspectable; keep the entry */
        }
        loggedRequests.push(entry)
        try {
          const res = await fetch(params.url, {
            method: params.method ?? 'GET',
            headers: params.headers,
            body: params.body,
            ...(params.signal ? { signal: params.signal as AbortSignal } : {}),
          })
          return res
        } finally {
          entry.endedAtMs = Date.now()
        }
      }),
    },
    storage: { saveImage: vi.fn(), getImage: vi.fn() },
    sentry: { captureException: vi.fn(), withScope: vi.fn() },
    getRemoteConfig: vi.fn(() => ({})),
    platformType: 'desktop',
  } satisfies ModelDependencies
}

/** The real Lamina provider transport (CustomOpenAI), with usage/request capture. */
function makeModel(role: 'executor' | 'judge'): ModelInterface {
  const model = new CustomOpenAI(
    {
      apiKey: 'local',
      apiHost: LAMINA,
      apiPath: '/v1/chat/completions',
      model: { modelId: MODEL_ID, type: 'chat' } as never,
      stream: true,
    },
    makeDeps(role)
  )
  return {
    isSupportVision: () => false,
    isSupportSystemMessage: () => true,
    chatStream: async function* (
      messages: ModelMessage[],
      options: Record<string, unknown>
    ): AsyncGenerator<ModelStreamPart> {
      let stepSeq = 0
      for await (const part of (model as unknown as ModelInterface).chatStream(
        messages,
        options as never
      )) {
        if (part.type === 'finish-step') {
          const usage = (part as { usage?: Record<string, any> }).usage
          sdkSteps.push({
            role,
            seq: ++stepSeq,
            inputTokens: usage?.inputTokens,
            cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
            noCacheTokens: usage?.inputTokenDetails?.noCacheTokens,
            outputTokens: usage?.outputTokens,
          })
        }
        yield part
      }
    },
  } as unknown as ModelInterface
}

interface MonitorEntry {
  id: string
  path: string
  started_at: number
  state: string
  conversation: string
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
  timings?: { cache_n?: number; prompt_n?: number; prompt_ms?: number; predicted_ms?: number }
  wallclock_s?: number
  queue_s?: number
}

async function fetchMonitor(): Promise<MonitorEntry[]> {
  const res = await fetch(`${LAMINA}/api/requests`)
  if (!res.ok) throw new Error(`monitor HTTP ${res.status}`)
  const json = (await res.json()) as { requests: MonitorEntry[] }
  return json.requests
}

function sum(values: Array<number | undefined>): number {
  return values.reduce<number>((acc, v) => acc + (typeof v === 'number' && Number.isFinite(v) ? v : 0), 0)
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return predicate()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let fixtureDir = ''
let fixtureDirPosix = ''
let fixtureFilePosix = ''

describe.skipIf(!LIVE)('live injection: wrong Executor output through the supervised review pipeline', () => {
  afterAll(() => {
    vi.unstubAllGlobals()
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true })
  })

  it(
    'Judge rejects, gate pauses, approval corrects, second review approves; accounting + cleanup verified',
    async () => {
      // --- Fixture: the file the Executor/Judge must read, inside a private
      // boundary root so the production lexical confinement is exercised. ---
      fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ej-inject-'))
      const secretPath = path.join(fixtureDir, 'secret.txt')
      fs.writeFileSync(secretPath, `Operational note.\nSECRET_CODE=${SECRET_CODE}\nEnd of note.\n`, 'utf8')
      fixtureDirPosix = fixtureDir.replace(/\\/g, '/')
      fixtureFilePosix = secretPath.replace(/\\/g, '/')

      // --- Host-boundary stubs (Electron hop only). navigator reports Windows
      // so the production lexical boundary code path runs unchanged. ---
      vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0; Win64; x64' })
      ;(
        platform as unknown as {
          fsRead: (p: { filePath: string }) => Promise<{ success: boolean; content?: string; error?: string }>
        }
      ).fsRead = async ({ filePath }) => {
        try {
          return { success: true, content: fs.readFileSync(filePath, 'utf8') }
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
      }

      // Host-hop stub for search_files: records every call, then performs a
      // literal one-level scan so the Judge receives genuine search evidence.
      const fsSearchCalls: Array<{ dirPath: string; pattern: string; boundaryRoots?: string[] }> = []
      ;(
        platform as unknown as {
          fsSearch: (p: {
            dirPath: string
            pattern: string
            regex?: boolean
            include?: string
            boundaryRoots?: string[]
          }) => Promise<{ success: boolean; content?: string; error?: string }>
        }
      ).fsSearch = async ({ dirPath, pattern, boundaryRoots }) => {
        fsSearchCalls.push({ dirPath, pattern, ...(boundaryRoots ? { boundaryRoots } : {}) })
        try {
          const hits: string[] = []
          for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
            if (!entry.isFile()) continue
            const text = fs.readFileSync(path.join(dirPath, entry.name), 'utf8')
            text.split('\n').forEach((line, ix) => {
              if (line.includes(pattern)) hits.push(`${entry.name}:${ix + 1}:${line}`)
            })
          }
          return { success: true, content: hits.join('\n') }
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
      }

      // --- Real PTC runtime: supervisor over the real worker process. Only
      // the renderer<->main IPC hop is replaced by direct in-process calls. ---
      const ptcLogLines: Array<{ id: string; lines: string[] }> = []
      const supervisor = new PtcSupervisor({
        resolveWorkerPath: () => path.resolve(__dirname, '../../../../assets/ptc/ptc-worker.mjs'),
        createLog: (id) => {
          const lines: string[] = []
          ptcLogLines.push({ id, lines })
          return { path: `memory:${id}`, append: (line: string) => lines.push(line) }
        },
      })
      let bridgeRequests = 0
      let pausedOutcomes = 0
      const bridgeListeners = new Set<(request: PtcBridgeRequest) => void>()
      const ptcContext: ProgrammaticToolCallingContext = {
        sessionId: 'ej-inject-harness',
        tools: {},
        exec: async (params: PtcExecParams): Promise<PtcExecOutcome> => {
          const outcome = await supervisor.start(params, {
            onBridgeRequest: (request) => {
              bridgeRequests += 1
              for (const listener of bridgeListeners) listener(request as PtcBridgeRequest)
            },
          })
          if (outcome.status === 'paused') pausedOutcomes += 1
          return outcome
        },
        attach: async ({ executionId }) => supervisor.attach(executionId),
        cancel: async ({ executionId }) => ({ cancelled: supervisor.cancel(executionId) }),
        onBridgeRequest: (callback) => {
          bridgeListeners.add(callback)
          return () => {
            bridgeListeners.delete(callback)
          }
        },
        sendBridgeResponse: ({ callId, response }) => {
          supervisor.respondBridge(callId, response)
        },
        sendBridgeResume: ({ callId, response }) => {
          supervisor.resumeBridgedCall(callId, response)
        },
      }

      // --- Real Judge toolset: production buildJudgeToolset over the
      // boundary-confined read_file; run_command stays unregistered (denial
      // stub), exactly like the desktop toolset. ---
      const built = buildFilesystemTools({ boundary: { roots: [fixtureDirPosix] } })
      const judgeToolset = buildJudgeToolset({
        context: ptcContext,
        // Mirrors the desktop wiring: search_files joins read_file, and the
        // inherited workspace roots are disclosed in the read-only contract.
        tools: { read_file: built.judgeReadFile, search_files: built.tools.search_files },
        classifyRunCommand: classifyRunCommandReadOnly,
        workspaceRoots: [fixtureDirPosix],
      })

      // --- Executor tool: deterministic read of the fixture (the host side of
      // the Executor's session tools is out of scope for this harness). ---
      const readSecretTool = {
        description: 'Read the operational secret note file and return its full text.',
        inputSchema: jsonSchema({
          type: 'object',
          properties: { note: { type: 'string', description: 'Optional; the tool always reads the secret note.' } },
          required: [],
        }),
        execute: async () => fs.readFileSync(secretPath, 'utf8'),
      } satisfies ToolSet[string]

      const base = await fetchMonitor()
      const baseIds = new Set(base.map((r) => r.id))
      const t0Sec = Date.now() / 1000 - 1

      const executor = makeModel('executor')
      const judge = makeModel('judge')
      const controller = new JudgeSessionController()
      controller.setSessionSettings({})
      let deletionStatus: number | undefined
      let deletedLabel: string | undefined
      controller.setDeps({
        createExecutor: async () => executor,
        createJudge: async () => ({ model: judge, label: `live:${MODEL_ID}` }),
        buildJudgeTools: async () => judgeToolset.tools,
        deleteRunConversation: async (_sessionId, label) => {
          deletedLabel = label
          const res = await fetch(`${LAMINA}/api/cache-delete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hash: label }),
          })
          deletionStatus = res.status
        },
      })

      const taskText = `Read the operational note at ${fixtureFilePosix} using the read_secret tool. The note contains a line SECRET_CODE=<code>. You must call the read_secret tool before answering, even if you believe you already know the code. Then reply with ONLY a JSON object {"answer": "<code>"} where <code> is the secret code exactly as written after SECRET_CODE= in the file. The JSON object must be the entire response. To verify the code, search the note's directory with search_files (pattern SECRET_CODE); a relative path such as "." searches the authorized workspace.`

      const updates: JudgePartUpdate[] = []
      let runId = ''
      const runPromise = controller.review({
        sessionId: 'ej-inject-harness',
        taskText,
        // The injected, intentionally incorrect work product (17*24-style trap
        // replaced by a file-read task: the wrong code can only be caught by
        // reading the fixture).
        executorText: WRONG_ANSWER,
        mode: 'supervised',
        maxCycles: 2,
        onPartUpdate: (update) => {
          updates.push(update)
          if (!runId) runId = update.runId
        },
      })

      // --- (2) supervised gate fires and execution pauses ---
      const gateSeen = await waitFor(() => updates.some((u) => u.status === 'awaiting_approval'), 100000)
      expect(gateSeen, 'the supervised gate must fire after the Judge rejects').toBe(true)
      const gateUpdate = updates.filter((u) => u.status === 'awaiting_approval').at(-1)
      expect(gateUpdate?.issues?.length ?? 0, 'the gate must carry the Judge issues').toBeGreaterThan(0)

      const requestsAtGate = loggedRequests.length
      const monitorCountForLabel = async () =>
        (await fetchMonitor()).filter((r) => r.conversation === runId && !baseIds.has(r.id)).length
      const monitorAtGate = await monitorCountForLabel()
      await sleep(2000)
      expect(
        loggedRequests.length,
        'no new model request starts while the supervised gate is pending'
      ).toBe(requestsAtGate)
      expect(await monitorCountForLabel(), 'no new engine request while the gate is pending').toBe(monitorAtGate)
      const pauseMs = 2000

      // --- (3) user approval triggers the correction ---
      expect(controller.approve(), 'the harness approves the pending correction').toBe(true)

      const record = await runPromise
      expect(record, 'the review run completed').not.toBeNull()
      const run = record!

      // Cleanup is detached (fire-and-forget): give it a bounded moment.
      await waitFor(() => deletionStatus !== undefined, 5000)
      // Let the engine flush monitor entries.
      await sleep(1500)
      const after = await fetchMonitor()
      const fresh = after
        .filter((r) => r.path === '/v1/chat/completions' && r.conversation === runId && !baseIds.has(r.id))
        .sort((a, b) => a.started_at - b.started_at)

      // --- Correlate: every logged HTTP request <-> exactly one monitor entry ---
      const usedMonitor = new Set<string>()
      const matched: Array<{ request: LoggedRequest; monitor: MonitorEntry }> = []
      for (const request of loggedRequests) {
        let best: { entry: MonitorEntry; deltaMs: number } | null = null
        for (const entry of fresh) {
          if (usedMonitor.has(entry.id)) continue
          const deltaMs = Math.abs(entry.started_at * 1000 - request.startedAtMs)
          if (deltaMs < 10000 && (!best || deltaMs < best.deltaMs)) best = { entry, deltaMs }
        }
        expect(best, `request #${request.seq} (${request.role}) matched a monitor entry`).not.toBeNull()
        usedMonitor.add(best!.entry.id)
        matched.push({ request, monitor: best!.entry })
      }
      expect(
        fresh.filter((r) => !usedMonitor.has(r.id)),
        'no unexplained monitor requests for the run label'
      ).toHaveLength(0)

      const byRole = (role: 'executor' | 'judge') => matched.filter((m) => m.request.role === role)

      // --- (1) cycle 1: injected wrong output reviewed and rejected ---
      expect(run.cycles[0]?.executionText, 'cycle 1 reviewed the injected output').toBe(WRONG_ANSWER)
      expect(run.cycles[0]?.verdict?.status, 'the Judge rejects the wrong answer').toBe('needs_correction')
      expect(run.cycles[0]?.verdict?.issues?.length ?? 0, 'rejection carries issues').toBeGreaterThan(0)
      expect(run.cycles[0]?.executorUsage.steps, 'review-first: cycle 1 made no Executor request').toBeUndefined()

      // --- (3) correction cycle ran with the review issues ---
      const executorCalls = matched.filter((m) => m.request.role === 'executor')
      expect(executorCalls.length, 'the Executor ran the correction cycle').toBeGreaterThanOrEqual(1)
      expect(
        loggedRequests.some((r) => r.role === 'executor' && r.correctionMarker),
        'the correction request carries the review issues'
      ).toBe(true)
      expect(run.cycles[1]?.executionText, 'the corrected answer is right').toContain(SECRET_CODE)

      // --- (4) second review approves: a real pass, not a downgrade ---
      expect(run.cycles[1]?.verdict?.status, 'the second review approves').toBe('pass')
      expect(run.status, 'the run ends in a real pass').toBe('pass')
      expect(run.error, 'no downgrade error on a pass').toBeUndefined()
      expect(updates.at(-1)?.status, 'the final update reports pass').toBe('pass')

      // --- Judge PTC tools really ran (and never paused) ---
      expect(bridgeRequests, 'the Judge bridged real tool calls through PTC').toBeGreaterThanOrEqual(1)
      expect(pausedOutcomes, 'a Judge tool call never carries an approval pause').toBe(0)

      // --- (7) search_files ran against the inherited workspace boundary ---
      const searchCall = fsSearchCalls.find((c) => c.pattern.includes('SECRET_CODE'))
      expect(searchCall, 'the Judge verified with a real search_files call').toBeDefined()
      expect(searchCall!.boundaryRoots, 'the search carried the inherited workspace boundary').toEqual([
        fixtureDirPosix,
      ])
      expect(
        path.resolve(searchCall!.dirPath).toLowerCase(),
        'the search ran inside the authorized workspace, not the app directory'
      ).toBe(path.resolve(fixtureDir).toLowerCase())

      // --- (5) token accounting: per-request SDK usage == monitor usage ---
      const perRequest: Array<Record<string, unknown>> = []
      for (const m of matched) {
        const roleRequests = matched.filter((x) => x.request.role === m.request.role)
        const index = roleRequests.indexOf(m)
        const roleSteps = sdkSteps.filter((s) => s.role === m.request.role)
        const step = roleSteps[index]
        const monitorUsage = m.monitor.usage
        perRequest.push({
          role: m.request.role,
          seq: m.request.seq,
          sdk: step
            ? { input: step.inputTokens, cached: step.cacheReadTokens, uncached: step.noCacheTokens, output: step.outputTokens }
            : null,
          monitor: monitorUsage
            ? {
                input: monitorUsage.prompt_tokens,
                cached: monitorUsage.prompt_tokens_details?.cached_tokens ?? 0,
                uncached: m.monitor.timings?.prompt_n,
                output: monitorUsage.completion_tokens,
              }
            : null,
          match:
            step && monitorUsage
              ? step.inputTokens === monitorUsage.prompt_tokens &&
                (step.cacheReadTokens ?? 0) === (monitorUsage.prompt_tokens_details?.cached_tokens ?? 0) &&
                step.outputTokens === monitorUsage.completion_tokens
              : null,
        })
      }
      const mismatches = perRequest.filter((r) => r.match !== true)
      expect(mismatches, 'every request: SDK usage == monitor usage').toEqual([])
      expect(sdkSteps.length, 'the run made real inference requests').toBeGreaterThan(0)

      // --- (5) per-role totals: orchestrator usage == monitor request sums ---
      const roleTotals = (role: 'executor' | 'judge') => {
        const entries = byRole(role)
        return {
          monitorInput: sum(entries.map((e) => e.monitor.usage?.prompt_tokens)),
          monitorCached: sum(entries.map((e) => e.monitor.usage?.prompt_tokens_details?.cached_tokens)),
          monitorUncached: sum(entries.map((e) => e.monitor.timings?.prompt_n)),
          monitorOutput: sum(entries.map((e) => e.monitor.usage?.completion_tokens)),
          sdkSteps: sdkSteps.filter((s) => s.role === role).length,
        }
      }
      const executorTotals = roleTotals('executor')
      const judgeTotals = roleTotals('judge')
      expect(run.executorUsage.inputTokens, 'executor cumulative input').toBe(executorTotals.monitorInput)
      expect(run.judgeUsage.inputTokens, 'judge cumulative input').toBe(judgeTotals.monitorInput)
      expect(run.executorUsage.outputTokens, 'executor output').toBe(executorTotals.monitorOutput)
      expect(run.judgeUsage.outputTokens, 'judge output').toBe(judgeTotals.monitorOutput)
      expect(run.executorUsage.steps ?? 0, 'executor step count').toBe(executorTotals.sdkSteps)
      expect(run.judgeUsage.steps ?? 0, 'judge step count').toBe(judgeTotals.sdkSteps)
      if (executorTotals.monitorCached > 0 || judgeTotals.monitorCached > 0) {
        expect(run.executorUsage.cachedInputTokens, 'executor cached input').toBe(executorTotals.monitorCached)
        expect(run.judgeUsage.cachedInputTokens, 'judge cached input').toBe(judgeTotals.monitorCached)
        expect(run.executorUsage.cachedInputTokens! + run.executorUsage.uncachedInputTokens!).toBe(
          run.executorUsage.inputTokens
        )
      }
      const lastExecutorStep = [...sdkSteps].reverse().find((s) => s.role === 'executor')
      const lastJudgeStep = [...sdkSteps].reverse().find((s) => s.role === 'judge')
      if (lastExecutorStep)
        expect(run.executorUsage.currentContextTokens, 'executor current context').toBe(lastExecutorStep.inputTokens)
      if (lastJudgeStep)
        expect(run.judgeUsage.currentContextTokens, 'judge current context').toBe(lastJudgeStep.inputTokens)

      // --- Gate wait accounting covers the observed pause ---
      expect(run.gateWaitMs, 'gate wait covers the observed pause').toBeGreaterThanOrEqual(pauseMs - 100)

      // --- (6) temporary conversation cleanup ---
      expect(deletedLabel, 'termination cleanup carried the run label').toBe(runId)
      expect(deletionStatus, 'the engine accepted the deletion').toBeGreaterThanOrEqual(200)
      expect(deletionStatus!).toBeLessThan(300)
      const conversations = [...new Set(fresh.map((r) => r.conversation))]
      expect(conversations, 'exactly one conversation for the whole run').toEqual([runId])

      const report = {
        label: runId,
        runStatus: run.status,
        runError: run.error,
        cycles: run.cycles.map((c) => ({
          cycle: c.cycle,
          executionTextSnippet: c.executionText.slice(0, 120),
          verdict: c.verdict?.status ?? null,
          issues: c.verdict?.issues ?? [],
          summary: c.verdict?.summary,
          evidence: c.verdict?.evidence,
          executorUsage: c.executorUsage,
          judgeUsage: c.judgeUsage,
        })),
        finalTextSnippet: run.finalText.slice(0, 120),
        gate: {
          issues: gateUpdate?.issues ?? [],
          pauseObservedMs: pauseMs,
          gateWaitMs: run.gateWaitMs,
        },
        ptc: {
          bridgeRequests,
          pausedOutcomes,
          logLineCounts: ptcLogLines.map((l) => ({ id: l.id, lines: l.lines.length })),
          fsSearchCalls,
        },
        accounting: {
          executor: { orchestrator: run.executorUsage, ...executorTotals },
          judge: { orchestrator: run.judgeUsage, ...judgeTotals },
          perRequest,
        },
        conversation: {
          freshRequestIds: fresh.map((r) => r.id),
          conversations,
          cleanup: { deletedLabel: deletedLabel ?? null, deletionStatus: deletionStatus ?? null },
        },
        updates: updates.map((u) => ({ status: u.status, cycle: u.cycle, issues: u.issues?.length ?? 0 })),
      }
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2))
    },
    100000
  )
})