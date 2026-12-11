/**
 * Live accounting audit (opt-in): drives the REAL Executor-Judge pipeline -
 * CustomOpenAI transport + AI SDK streamText loop + orchestrator drain -
 * against the live Lamina engine, then audits every number the pipeline
 * produces against Lamina Monitor's per-request statistics (/api/requests).
 *
 * Enabled only with RUN_EJ_LIVE_LAMINA=1 (same convention as live-lamina.test).
 * External state touched: Lamina inference requests on localhost:8080, its
 * read-only monitor, and one temporary 8-char conversation (deleted after).
 *
 * What it audits (per role and per run):
 *   1. per-request: SDK-seen usage (finish-step) == monitor usage
 *      (prompt_tokens = current context of that request,
 *       prompt_tokens_details.cached_tokens = cached prefix,
 *       completion_tokens = generated output)
 *   2. per-role totals: orchestrator EjUsage == sum of that role's monitor
 *      requests (cumulative input, cached input, uncached input, output)
 *   3. the five quantities stay distinct: current context (last step prompt)
 *      vs cumulative input (sum of step prompts) vs cached vs uncached vs output
 *   4. duration: cycle/run wall time vs the monitor's per-request wallclock_s
 *      and the engine timings (prompt_ms + predicted_ms)
 *
 * The Judge runs text-only (no PTC bridge outside Electron, the documented
 * fallback); the Executor gets one deterministic arithmetic tool so its
 * correction cycle can span multiple steps with a cache-hit second request.
 */

import fs from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import type { ApiRequestOptions, ModelDependencies } from '@shared/types/adapters'
import type { ModelMessage, ToolSet } from 'ai'
import { jsonSchema } from 'ai'
import CustomOpenAI from '@shared/providers/definitions/models/custom-openai'
import {
  buildJudgeSystemPrompt,
} from './judge-session'
import { runExecutorJudge, type EjRunRecord } from './orchestrator'

const LIVE = process.env.RUN_EJ_LIVE_LAMINA === '1'
const LAMINA = process.env.EJ_LAMINA_BASE ?? 'http://localhost:8080'
const MODEL_ID = process.env.EJ_LAMINA_MODEL ?? 'AnyModel'
const LABEL = process.env.EJ_AUDIT_LABEL ?? 'ejvrf001'
const REPORT_PATH =
  process.env.EJ_AUDIT_REPORT ??
  'C:/Users/nou1/AppData/Local/Temp/chatbox-sandbox/2beeb64c/ej-audit-report.json'

interface LoggedRequest {
  role: 'executor' | 'judge'
  seq: number
  startedAtMs: number
  endedAtMs: number
  labelSent: boolean
}

interface SdkStepUsage {
  role: 'executor' | 'judge'
  seq: number
  atMs: number
  inputTokens?: number
  cacheReadTokens?: number
  noCacheTokens?: number
  outputTokens?: number
  totalTokens?: number
  stepTimeMs?: number
  toolExecutionMs?: number
  enginePromptMs?: number
  engineDecodeMs?: number
  enginePromptTokens?: number
}

interface SdkFinishUsage {
  role: 'executor' | 'judge'
  inputTokens?: number
  cacheReadTokens?: number
  noCacheTokens?: number
  outputTokens?: number
  totalTokens?: number
}

const loggedRequests: LoggedRequest[] = []
const sdkSteps: SdkStepUsage[] = []
const sdkFinishes: SdkFinishUsage[] = []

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
          labelSent: false,
        }
        try {
          const parsed = JSON.parse(typeof params.body === 'string' ? params.body : '{}') as Record<string, unknown>
          entry.labelSent = typeof parsed.lamina_conversation_id === 'string' && parsed.lamina_conversation_id === LABEL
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
          const perf = (part as unknown as { performance?: Record<string, number | undefined> }).performance
          const timing = (part as { providerMetadata?: Record<string, any> }).providerMetadata
            ?.chatboxEngineTiming
          sdkSteps.push({
            role,
            seq: ++stepSeq,
            atMs: Date.now(),
            inputTokens: usage?.inputTokens,
            cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
            noCacheTokens: usage?.inputTokenDetails?.noCacheTokens,
            outputTokens: usage?.outputTokens,
            totalTokens: usage?.totalTokens,
            stepTimeMs: perf?.stepTimeMs,
            toolExecutionMs: perf?.toolExecutionMs,
            enginePromptMs: timing?.promptMs,
            engineDecodeMs: timing?.decodeMs,
            enginePromptTokens: timing?.promptTokens,
          })
        } else if (part.type === 'finish') {
          const total = (part as { totalUsage?: Record<string, any> }).totalUsage
          sdkFinishes.push({
            role,
            inputTokens: total?.inputTokens,
            cacheReadTokens: total?.inputTokenDetails?.cacheReadTokens,
            noCacheTokens: total?.inputTokenDetails?.noCacheTokens,
            outputTokens: total?.outputTokens,
            totalTokens: total?.totalTokens,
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
  finished_at?: number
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
  first_token_s?: number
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

describe.skipIf(!LIVE)('live accounting audit vs Lamina Monitor (real transport)', () => {
  it(
    'executor+judge token and duration accounting matches the monitor request statistics',
    async () => {
      const base = await fetchMonitor()
      const t0Ms = Date.now()
      const baseIds = new Set(base.map((r) => r.id))

      const executor = makeModel('executor')
      const judge = makeModel('judge')

      const multiplyTool = {
        description: 'Multiply two integers and return the product as a string.',
        inputSchema: jsonSchema({
          type: 'object',
          properties: { a: { type: 'integer' }, b: { type: 'integer' } },
          required: ['a', 'b'],
        }),
        execute: async (input: { a: number; b: number }) => String(input.a * input.b),
      } satisfies ToolSet[string]

      const runStartedAt = Date.now()
      const record: EjRunRecord = await runExecutorJudge({
        task: {
          id: `${LABEL}-task`,
          role: 'user',
          timestamp: runStartedAt,
          contentParts: [
            {
              type: 'text',
              text:
                'Compute 17 multiplied by 24. You must call the multiply tool for the arithmetic before answering, even if you believe you already know the result. Then reply with ONLY a JSON object {"answer": <integer>} where <integer> is the product. The JSON object must be the entire response.',
            },
          ],
        },
        ports: {
          executor,
          judge,
          executorTools: { multiply: multiplyTool },
          systemPrompt: { executor: '', judge: buildJudgeSystemPrompt('English') },
          maxCycles: 2,
          conversationLabel: LABEL,
          // Correction-first: cycle 1 skips the review and runs the Executor
          // directly, so the audit always sees real Executor requests (a
          // text-only Judge may lawfully answer "unverified" in cycle 1 and
          // end the run before any Executor call).
          seedIssues: ['The arithmetic result is incorrect: 17 multiplied by 24 equals 408, not 401.'],
        },
      })
      const runEndedAt = Date.now()

      // Let the engine flush monitor entries.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const after = await fetchMonitor()
      const fresh = after
        .filter((r) => r.path === '/v1/chat/completions' && !baseIds.has(r.id) && r.conversation === LABEL)
        .sort((a, b) => a.started_at - b.started_at)

      // Clean up the run's temporary conversation.
      const del = await fetch(`${LAMINA}/api/cache-delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hash: LABEL }),
      })

      // --- Correlate: every logged HTTP request <-> exactly one monitor entry ---
      const usedMonitor = new Set<string>()
      const matched: Array<{ request: LoggedRequest; monitor: MonitorEntry; deltaMs: number }> = []
      for (const request of loggedRequests) {
        let best: { entry: MonitorEntry; deltaMs: number } | null = null
        for (const entry of fresh) {
          if (usedMonitor.has(entry.id)) continue
          const deltaMs = Math.abs(entry.started_at * 1000 - request.startedAtMs)
          if (deltaMs < 10000 && (!best || deltaMs < best.deltaMs)) best = { entry, deltaMs }
        }
        expect(best, `request #${request.seq} (${request.role}) matched a monitor entry`).not.toBeNull()
        usedMonitor.add(best!.entry.id)
        matched.push({ request, monitor: best!.entry, deltaMs: best!.deltaMs })
      }
      expect(
        fresh.filter((r) => !usedMonitor.has(r.id)),
        'no unexplained monitor requests for the run label'
      ).toHaveLength(0)

      const byRole = (role: 'executor' | 'judge') => matched.filter((m) => m.request.role === role)

      // --- (1) per-request: SDK-seen usage == monitor usage ---
      const perRequest: Array<Record<string, unknown>> = []
      for (const m of matched) {
        const roleRequests = matched.filter((x) => x.request.role === m.request.role)
        const index = roleRequests.indexOf(m)
        const roleSteps = sdkSteps.filter((s) => s.role === m.request.role)
        // Steps arrive in request order; each HTTP request emits exactly one finish-step.
        const step = roleSteps[index]
        const monitorUsage = m.monitor.usage
        perRequest.push({
          role: m.request.role,
          seq: m.request.seq,
          sdk: step
            ? {
                input: step.inputTokens,
                cached: step.cacheReadTokens,
                uncached: step.noCacheTokens,
                output: step.outputTokens,
                stepTimeMs: step.stepTimeMs,
                enginePromptMs: step.enginePromptMs,
                engineDecodeMs: step.engineDecodeMs,
              }
            : null,
          monitor: monitorUsage
            ? {
                input: monitorUsage.prompt_tokens,
                cached: monitorUsage.prompt_tokens_details?.cached_tokens ?? 0,
                uncached: m.monitor.timings?.prompt_n,
                output: monitorUsage.completion_tokens,
              }
            : null,
          match: step && monitorUsage
            ? step.inputTokens === monitorUsage.prompt_tokens &&
              (step.cacheReadTokens ?? 0) === (monitorUsage.prompt_tokens_details?.cached_tokens ?? 0) &&
              step.outputTokens === monitorUsage.completion_tokens
            : null,
        })
      }
      const mismatches = perRequest.filter((r) => r.match !== true)

      // --- (2) per-role totals: orchestrator vs monitor ---
      const roleTotals = (role: 'executor' | 'judge') => {
        const entries = byRole(role)
        return {
          monitorInput: sum(entries.map((e) => e.monitor.usage?.prompt_tokens)),
          monitorCached: sum(entries.map((e) => e.monitor.usage?.prompt_tokens_details?.cached_tokens)),
          monitorUncached: sum(entries.map((e) => e.monitor.timings?.prompt_n)),
          monitorOutput: sum(entries.map((e) => e.monitor.usage?.completion_tokens)),
          monitorWallclockMs: sum(entries.map((e) => (e.monitor.wallclock_s ?? 0) * 1000)),
          monitorQueueMs: sum(entries.map((e) => (e.monitor.queue_s ?? 0) * 1000)),
          monitorPromptMs: sum(entries.map((e) => e.monitor.timings?.prompt_ms)),
          monitorDecodeMs: sum(entries.map((e) => e.monitor.timings?.predicted_ms)),
          monitorEngineMs: sum(entries.map((e) => ((e.monitor.timings?.prompt_ms ?? 0) + (e.monitor.timings?.predicted_ms ?? 0)))),
          sdkStepTimeMs: sum(sdkSteps.filter((s) => s.role === role).map((s) => s.stepTimeMs)),
          sdkSteps: sdkSteps.filter((s) => s.role === role).length,
          sdkFinish: sdkFinishes.find((f) => f.role === role),
        }
      }
      const executorTotals = roleTotals('executor')
      const judgeTotals = roleTotals('judge')

      // --- (4) duration ---
      const cycleDurations = record.cycles.map((c) => ({ cycle: c.cycle, durationMs: c.durationMs }))
      const runWallMs = runEndedAt - runStartedAt

      const report = {
        label: LABEL,
        runStatus: record.status,
        run: {
          recordTotalDurationMs: record.totalDurationMs,
          harnessWallMs: runWallMs,
          monitorWallclockMsAll: sum(fresh.map((r) => (r.wallclock_s ?? 0) * 1000)),
          cycleDurations,
        },
        executor: {
          orchestratorUsage: record.executorUsage,
          ...executorTotals,
        },
        judge: {
          orchestratorUsage: record.judgeUsage,
          ...judgeTotals,
        },
        perRequest,
        sdkSteps,
        sdkFinishes,
        monitorRequests: fresh.map((r) => ({
          id: r.id,
          usage: r.usage,
          timings: r.timings
            ? { cache_n: r.timings.cache_n, prompt_n: r.timings.prompt_n, prompt_ms: r.timings.prompt_ms, predicted_ms: r.timings.predicted_ms }
            : undefined,
          wallclock_s: r.wallclock_s,
          queue_s: r.queue_s,
          first_token_s: r.first_token_s,
        })),
        cleanup: { deletionStatus: del.status },
      }
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2))
      console.log('AUDIT REPORT', JSON.stringify(report.executor))
      console.log('AUDIT REPORT', JSON.stringify(report.judge))
      console.log('AUDIT PER-REQUEST', JSON.stringify(perRequest))

      expect(mismatches, 'every request: SDK usage == monitor usage').toEqual([])
      expect(sdkSteps.length, 'the run made real inference requests').toBeGreaterThan(0)
      expect(
        sdkSteps.every((s) => s.role === 'judge' ? true : true) && loggedRequests.every((r) => r.labelSent),
        'every request carried the run label'
      ).toBe(true)

      // --- (3)+(2) the audit assertions on the accounting semantics ---
      // Cumulative input per role must equal the monitor's summed prompt tokens.
      expect(record.executorUsage.inputTokens, 'executor cumulative input').toBe(executorTotals.monitorInput)
      expect(record.judgeUsage.inputTokens, 'judge cumulative input').toBe(judgeTotals.monitorInput)
      // Generated output per role must equal the monitor's summed completion tokens.
      expect(record.executorUsage.outputTokens, 'executor output').toBe(executorTotals.monitorOutput)
      expect(record.judgeUsage.outputTokens, 'judge output').toBe(judgeTotals.monitorOutput)
      // The run wall time must cover the engine's own wall time.
      expect(record.totalDurationMs, 'run duration covers engine wall time').toBeGreaterThanOrEqual(
        report.run.monitorWallclockMsAll - 50
      )
      // The five quantities must be distinguishable: whenever the engine served
      // cache hits, cached+uncached must reconcile with cumulative input, and
      // the accounting must SAY so (these fields are the audit's subject).
      if (executorTotals.monitorCached > 0 || judgeTotals.monitorCached > 0) {
        expect(record.executorUsage.cachedInputTokens, 'executor cached input recorded').toBe(
          executorTotals.monitorCached
        )
        expect(record.judgeUsage.cachedInputTokens, 'judge cached input recorded').toBe(judgeTotals.monitorCached)
        expect(record.executorUsage.uncachedInputTokens, 'executor uncached input recorded').toBe(
          executorTotals.monitorUncached
        )
        expect(record.judgeUsage.uncachedInputTokens, 'judge uncached input recorded').toBe(
          judgeTotals.monitorUncached
        )
        expect(record.executorUsage.cachedInputTokens! + record.executorUsage.uncachedInputTokens!).toBe(
          record.executorUsage.inputTokens
        )
      }
      // Current context: the last step's prompt of each role, never a loop sum.
      const lastExecutorStep = [...sdkSteps].reverse().find((s) => s.role === 'executor')
      const lastJudgeStep = [...sdkSteps].reverse().find((s) => s.role === 'judge')
      if (lastExecutorStep) {
        expect(record.executorUsage.currentContextTokens, 'executor current context').toBe(
          lastExecutorStep.inputTokens
        )
      }
      if (lastJudgeStep) {
        expect(record.judgeUsage.currentContextTokens, 'judge current context').toBe(lastJudgeStep.inputTokens)
      }

      // Step counts: one per HTTP request the role made.
      expect(record.executorUsage.steps ?? 0, 'executor step count').toBe(executorTotals.sdkSteps)
      expect(record.judgeUsage.steps ?? 0, 'judge step count').toBe(judgeTotals.sdkSteps)

      // Duration: per-role engine compute equals the monitor's summed engine
      // timings, and the role wall time equals the SDK's summed step times.
      expect(record.executorTiming?.enginePromptMs ?? 0, 'executor engine prefill').toBeCloseTo(
        executorTotals.monitorPromptMs, 1
      )
      expect(record.executorTiming?.engineDecodeMs ?? 0, 'executor engine decode').toBeCloseTo(
        executorTotals.monitorDecodeMs, 1
      )
      expect(record.judgeTiming?.enginePromptMs ?? 0, 'judge engine prefill').toBeCloseTo(
        judgeTotals.monitorPromptMs, 1
      )
      expect(record.judgeTiming?.engineDecodeMs ?? 0, 'judge engine decode').toBeCloseTo(
        judgeTotals.monitorDecodeMs, 1
      )
      expect(record.executorTiming?.wallMs ?? 0, 'executor wall').toBeCloseTo(executorTotals.sdkStepTimeMs, 0)
      expect(record.judgeTiming?.wallMs ?? 0, 'judge wall').toBeCloseTo(judgeTotals.sdkStepTimeMs, 0)
      // Engine compute is a subset of wall time whenever the engine queued.
      expect(
        (record.executorTiming?.enginePromptMs ?? 0) + (record.executorTiming?.engineDecodeMs ?? 0)
      ).toBeLessThanOrEqual((record.executorTiming?.wallMs ?? 0) + 1)
      // No supervised gate in this run: zero wait.
      expect(record.gateWaitMs, 'no gate in an ungated run').toBe(0)
    },
    300000
  )

  it(
    'maps the engine cached prefix onto cached/uncached usage details (live cache hit)',
    async () => {
      // A second conversation turn under one label: the engine serves the
      // shared prefix from its prompt cache, so the SDK's usage details must
      // carry the split and cached + uncached must reconcile with the input.
      const label = `${LABEL.slice(0, 6)}c1`
      const model = makeModel('judge')
      // A long shared prefix makes the second request's cache hit near-certain
      // even when the engine is contended: the whole first prompt is the
      // prefix the appended turn re-sends.
      const prefix =
        'Reference material: ' +
        Array.from({ length: 40 }, (_, i) => `Item ${i}: the quick brown fox jumps over the lazy dog near the riverbank at dawn.`).join(' ')
      const messages: ModelMessage[] = [
        { role: 'user', content: `${prefix}\n\nAcknowledge with exactly: OK` },
      ]
      const drainOnce = async () => {
        let step: SdkStepUsage | undefined
        const generator = (model as unknown as { chatStream: (m: ModelMessage[], o: unknown) => AsyncGenerator<ModelStreamPart> })
          .chatStream(messages, { conversationLabel: label })
        for await (const part of generator) {
          if (part.type === 'finish-step') {
            const usage = (part as { usage?: Record<string, any> }).usage
            step = {
              role: 'judge',
              seq: 0,
              atMs: 0,
              inputTokens: usage?.inputTokens,
              cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
              noCacheTokens: usage?.inputTokenDetails?.noCacheTokens,
              outputTokens: usage?.outputTokens,
            }
          }
        }
        messages.push(
          { role: 'assistant', content: 'OK' },
          { role: 'user', content: 'Now reply with exactly: OK2' }
        )
        return step
      }
      await drainOnce()
      const second = await drainOnce()
      const del = await fetch(`${LAMINA}/api/cache-delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hash: label }),
      })
      expect(del.status, 'cleanup').toBeGreaterThanOrEqual(200)
      expect(second, 'the appended turn got a usage record').toBeDefined()
      expect(second!.inputTokens, 'the second request saw the grown context').toBeGreaterThan(0)
      // Whatever cache share the engine served must appear in the details and
      // reconcile exactly with the request prompt.
      const cached = second!.cacheReadTokens ?? 0
      const uncached = second!.noCacheTokens ?? 0
      console.log(`LIVE CACHE PROBE: input=${second!.inputTokens} cached=${cached} uncached=${uncached}`)
      expect(cached + uncached, 'cached + uncached === input').toBe(second!.inputTokens)
      expect(cached, 'the engine served the shared prefix from its prompt cache').toBeGreaterThan(0)
      expect(uncached, 'a cache hit leaves fresh tokens behind').toBeLessThan(second!.inputTokens!)
    },
    120000
  )
})