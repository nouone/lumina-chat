import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import { ApiError } from '@shared/models/errors'
import type { Message } from '@shared/types'
import type { ModelMessage, ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import {
  buildVerdictInstruction,
  EJ_DEFAULT_LANGUAGE_NAME,
  EJ_MAX_CYCLES_DEFAULT,
  EJ_MAX_CYCLES_HARD_CAP,
  drainChatStream,
  isSubscriptionLimitError,
  normalizeMaxCycles,
  parseJudgeVerdict,
  runExecutorJudge,
  type EjPorts,
} from './orchestrator'

function textMessage(id: string, role: Message['role'], text: string): Message {
  return { id, role, timestamp: 1, contentParts: [{ type: 'text', text }] }
}

interface FakeModelOptions {
  /**
   * Responses yielded in order, one per chatStream call. `toolEvidence` yields
   * a successful run_program tool-result part before the finish part, the
   * shape the orchestrator counts as an independent evidence retrieval.
   */
  responses: Array<{
    text: string
    toolEvidence?: boolean
    /** Override the tool-result output (default: a successful PTC result). */
    toolOutput?: unknown
    usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number }
  }>
  /** When set, the Nth chatStream call throws this error (0-based). */
  throwAt?: number
  throwWith?: unknown
}

const defaultToolEvidenceOutput = {
  status: 'completed',
  result: '"ok"',
  usage: { bridgeCalls: 2, consoleChars: 0, durationMs: 5 },
}

function fakeModel(options: FakeModelOptions): ModelInterface {
  let call = 0
  const model = {
    name: 'fake',
    modelId: 'fake-model',
    isSupportVision: () => false,
    isSupportToolUse: () => true,
    isSupportSystemMessage: () => true,
    chat: vi.fn(),
    chatStream: vi.fn(async function* (messages: ModelMessage[]) {
      const index = call++
      if (options.throwAt === index) throw options.throwWith ?? new Error('provider failed')
      const response = options.responses[Math.min(index, options.responses.length - 1)]
      yield { type: 'text-delta', text: response.text } as ModelStreamPart
      if (response.toolEvidence) {
        yield {
          type: 'tool-result',
          toolCallId: `tc-${index}`,
          toolName: 'run_program',
          input: { code: 'stub' },
          output: response.toolOutput !== undefined ? response.toolOutput : defaultToolEvidenceOutput,
        } as unknown as ModelStreamPart
      }
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          promptTokens: response.usage?.promptTokens ?? 10,
          completionTokens: response.usage?.completionTokens ?? 5,
          totalTokens: response.usage?.totalTokens ?? 15,
        },
      } as unknown as ModelStreamPart
      void messages
    }),
    normalizeCompletedResponse: (parts: Message['contentParts']) => parts,
    paint: vi.fn(),
  }
  return model as unknown as ModelInterface
}

function basePorts(overrides: Partial<EjPorts> = {}): EjPorts {
  return {
    executor: fakeModel({ responses: [{ text: 'executor output' }] }),
    judge: fakeModel({ responses: [{ text: '{"status":"pass","summary":"ok"}' }] }),
    systemPrompt: { executor: 'exec system', judge: 'judge system' },
    // Default: the Judge has verification tools, so a pass verdict is a real
    // approval. Tests for the fail-closed downgrade override judgeTools.
    judgeTools: { run_program: { description: 'stub' } } as unknown as ToolSet,
    ...overrides,
  }
}

describe('normalizeMaxCycles', () => {
  it('defaults, floors and hard-caps', () => {
    expect(normalizeMaxCycles(undefined)).toBe(EJ_MAX_CYCLES_DEFAULT)
    expect(normalizeMaxCycles(0)).toBe(EJ_MAX_CYCLES_DEFAULT)
    expect(normalizeMaxCycles(-3)).toBe(EJ_MAX_CYCLES_DEFAULT)
    expect(normalizeMaxCycles(2.7)).toBe(2)
    expect(normalizeMaxCycles(99)).toBe(EJ_MAX_CYCLES_HARD_CAP)
  })
})

describe('parseJudgeVerdict (fail-closed)', () => {
  it('parses pass and needs_correction verdicts', () => {
    expect(parseJudgeVerdict('{"status":"pass","summary":"ok"}').verdict).toEqual({
      status: 'pass',
      issues: [],
      summary: 'ok',
    })
    expect(parseJudgeVerdict('{"status":"needs_correction","issues":["a","b"]}').verdict).toEqual({
      status: 'needs_correction',
      issues: ['a', 'b'],
    })
  })

  it('extracts JSON from fenced or prose-wrapped responses', () => {
    expect(parseJudgeVerdict('Here is my verdict:\n```json\n{"status":"pass"}\n```').verdict).toEqual({
      status: 'pass',
      issues: [],
      summary: undefined,
    })
  })

  it('parses unverified verdicts and evidence arrays', () => {
    expect(
      parseJudgeVerdict('{"status":"unverified","summary":"tools unavailable"}').verdict
    ).toEqual({ status: 'unverified', issues: [], summary: 'tools unavailable' })
    expect(
      parseJudgeVerdict('{"status":"pass","summary":"ok","evidence":["src/a.ts:12 x", "", 5]}').verdict
    ).toEqual({ status: 'pass', issues: [], summary: 'ok', evidence: ['src/a.ts:12 x'] })
    expect(
      parseJudgeVerdict('{"status":"needs_correction","issues":["a"],"evidence":["e1"]}').verdict
    ).toEqual({ status: 'needs_correction', issues: ['a'], evidence: ['e1'] })
  })

  it('parses non-blocking minor/informational notes on pass and needs_correction', () => {
    expect(
      parseJudgeVerdict('{"status":"pass","summary":"ok","notes":["Minor: stale comment","", 7]}').verdict
    ).toEqual({ status: 'pass', issues: [], summary: 'ok', notes: ['Minor: stale comment'] })
    expect(
      parseJudgeVerdict('{"status":"needs_correction","issues":["Major: leak"],"notes":["Informational: doc"]}').verdict
    ).toEqual({ status: 'needs_correction', issues: ['Major: leak'], notes: ['Informational: doc'] })
    expect(parseJudgeVerdict('{"status":"pass","summary":"ok","notes":[]}').verdict).toEqual({
      status: 'pass',
      issues: [],
      summary: 'ok',
    })
  })

  it('rejects malformed, empty, unknown-status and issue-less verdicts', () => {
    expect(parseJudgeVerdict('').error).toMatch(/empty/i)
    expect(parseJudgeVerdict('no json here').error).toMatch(/no JSON/i)
    expect(parseJudgeVerdict('{not json}').error).toMatch(/valid JSON/i)
    expect(parseJudgeVerdict('{"status":"maybe"}').error).toMatch(/unrecognized status/i)
    expect(parseJudgeVerdict('{"status":"needs_correction","issues":[]}').error).toMatch(/no issues/i)
    expect(parseJudgeVerdict('{"status":"unverified"}').error).toMatch(/no summary/i)
    expect(parseJudgeVerdict('[1,2,3]').error).toMatch(/no JSON object/i)
  })
})

describe('drainChatStream', () => {
  it('collects text and usage from finish parts', async () => {
    async function* stream() {
      yield { type: 'text-delta', text: 'hello ' } as ModelStreamPart
      yield { type: 'text-delta', text: 'world' } as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.text).toBe('hello world')
    // No finish-step parts: the whole input is one request's prompt, so the
    // current context equals it.
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10, currentContextTokens: 7 })
    expect(result.finishReason).toBe('stop')
    expect(result.timing).toEqual({})
  })

  it('captures the AI SDK finish-part totalUsage (the real stream shape)', async () => {
    // Regression: ai@7 TextStreamPart puts the loop total on `finish.totalUsage`,
    // not `finish.usage`; reading only `usage` showed 0 in / 0 out on every card.
    async function* stream() {
      yield { type: 'text-delta', text: 'ok' } as ModelStreamPart
      yield {
        type: 'finish-step',
        finishReason: 'tool-calls',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 150, outputTokens: 35, totalTokens: 185 },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    // The finish total wins over the per-step fallback, not summed with it;
    // the step parts still contribute the step count and the last-step context.
    expect(result.usage).toEqual({
      inputTokens: 150,
      outputTokens: 35,
      totalTokens: 185,
      steps: 1,
      currentContextTokens: 100,
    })
  })

  it('keeps the cached/uncached split from the loop total details', async () => {
    // The AI SDK carries the cache split on inputTokenDetails; cached is a
    // SUBSET of inputTokens, never an addition on top of it.
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: {
          inputTokens: 1000,
          outputTokens: 10,
          totalTokens: 1010,
          inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 800 },
        },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: {
          inputTokens: 1000,
          outputTokens: 10,
          totalTokens: 1010,
          inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 800 },
        },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 10,
      totalTokens: 1010,
      cachedInputTokens: 800,
      uncachedInputTokens: 200,
      steps: 1,
      currentContextTokens: 1000,
    })
    expect(result.usage.cachedInputTokens! + result.usage.uncachedInputTokens!).toBe(result.usage.inputTokens)
  })

  it('reports reasoning tokens as a subset of output, never added to it', async () => {
    // The SDK carries the reasoning split on outputTokenDetails. It is a
    // SUBSET of outputTokens: the accounting must show it separately without
    // inflating the totals.
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          outputTokenDetails: { reasoningTokens: 18 },
        },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          outputTokenDetails: { reasoningTokens: 18 },
        },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage.outputTokens).toBe(30)
    expect(result.usage.reasoningTokens).toBe(18)
    expect(result.usage.totalTokens).toBe(130)
  })

  it('falls back to per-step reasoning details when the finish total lacks them', async () => {
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          outputTokenDetails: { reasoningTokens: 18 },
        },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage.reasoningTokens).toBe(18)
    // The finish total still wins for every other quantity (no double-count).
    expect(result.usage.outputTokens).toBe(30)
  })

  it('leaves reasoning tokens undefined when no provider reports the split', async () => {
    async function* stream() {
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage.reasoningTokens).toBeUndefined()
  })

  it('separates current context from cumulative input across steps', async () => {
    // A two-step agent loop: step 2 re-sends step 1's context. Cumulative
    // input is the loop sum; the current context is only the LAST prompt.
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'tool-calls',
        usage: { inputTokens: 500, outputTokens: 20, totalTokens: 520, inputTokenDetails: { noCacheTokens: 500, cacheReadTokens: 0 } },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: { inputTokens: 700, outputTokens: 30, totalTokens: 730, inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 600 } },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: { inputTokens: 1200, outputTokens: 50, totalTokens: 1250, inputTokenDetails: { noCacheTokens: 600, cacheReadTokens: 600 } },
      } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage.inputTokens).toBe(1200) // cumulative, never the context
    expect(result.usage.currentContextTokens).toBe(700) // last step's prompt only
    expect(result.usage.steps).toBe(2)
    expect(result.usage.cachedInputTokens).toBe(600)
    expect(result.usage.uncachedInputTokens).toBe(600)
  })

  it('aggregates per-role duration from step performance and engine metadata', async () => {
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        performance: { stepTimeMs: 1500, toolExecutionMs: 12 },
        providerMetadata: { chatboxEngineTiming: { promptMs: 300, decodeMs: 1100, promptTokens: 10 } },
      } as unknown as ModelStreamPart
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 },
        performance: { stepTimeMs: 800, toolExecutionMs: 0 },
        providerMetadata: { chatboxEngineTiming: { promptMs: 100, decodeMs: 650, promptTokens: 5 } },
      } as unknown as ModelStreamPart
      yield { type: 'finish', finishReason: 'stop' } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.timing).toEqual({ wallMs: 2300, enginePromptMs: 400, engineDecodeMs: 1750 })
    // Without a finish total, the step accumulation carries the usage.
    expect(result.usage).toEqual({
      inputTokens: 30,
      outputTokens: 5,
      totalTokens: 35,
      steps: 2,
      currentContextTokens: 20,
    })
  })

  it('falls back to finish-step usage when finish carries none', async () => {
    async function* stream() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 },
      } as unknown as ModelStreamPart
      yield { type: 'finish', finishReason: 'stop' } as unknown as ModelStreamPart
    }
    const result = await drainChatStream(stream())
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 8, totalTokens: 48, steps: 1, currentContextTokens: 40 })

    // A stream that ends without any finish part keeps the step accumulation too.
    async function* truncated() {
      yield {
        type: 'finish-step',
        finishReason: 'stop',
        usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
      } as unknown as ModelStreamPart
    }
    const truncatedResult = await drainChatStream(truncated())
    expect(truncatedResult.usage).toEqual({ inputTokens: 11, outputTokens: 2, totalTokens: 13, steps: 1, currentContextTokens: 11 })
  })

  it('stops on abort signal', async () => {
    const controller = new AbortController()
    async function* stream() {
      yield { type: 'text-delta', text: 'a' } as ModelStreamPart
      controller.abort()
      yield { type: 'text-delta', text: 'b' } as ModelStreamPart
    }
    await expect(drainChatStream(stream(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('isSubscriptionLimitError', () => {
  it('recognizes 429 ApiError and the subscription limit message', () => {
    expect(isSubscriptionLimitError(new ApiError('limited', undefined, 429))).toBe(true)
    expect(isSubscriptionLimitError(new Error('ChatGPT plan usage is temporarily limited. Check ChatGPT Settings.'))).toBe(true)
    expect(isSubscriptionLimitError(new Error('other'))).toBe(false)
  })
})

describe('buildVerdictInstruction', () => {
  it('defaults the verdict string language to English', () => {
    const instruction = buildVerdictInstruction()
    expect(instruction).toContain(`Write the summary and every issue in ${EJ_DEFAULT_LANGUAGE_NAME}`)
  })

  it('follows the language selected in Settings', () => {
    expect(buildVerdictInstruction('简体中文')).toContain('Write the summary and every issue in 简体中文')
  })

  it('falls back to English for blank language names', () => {
    expect(buildVerdictInstruction('   ')).toContain(`in ${EJ_DEFAULT_LANGUAGE_NAME}`)
  })

  it('keeps the strict JSON verdict contract', () => {
    const instruction = buildVerdictInstruction('日本語')
    expect(instruction).toContain('{"status":"pass","summary":"...","evidence":["..."],"notes":["Minor: ..."]}')
    expect(instruction).toContain('{"status":"needs_correction","issues":["Critical: ...","Major: ..."],"evidence":["..."],"notes":["Minor: ..."]}')
    expect(instruction).toContain('{"status":"unverified","summary":"..."}')
  })

  it('classifies findings by severity and blocks only Critical/Major', () => {
    const instruction = buildVerdictInstruction()
    expect(instruction).toContain('- Critical: security vulnerabilities, data loss, crashes.')
    expect(instruction).toContain('- Major: functional defects, resource leaks, unmet requirements, regressions.')
    expect(instruction).toContain('- Minor: maintainability issues and noncritical inconsistencies.')
    expect(instruction).toContain('- Informational: inaccurate line numbers, documentation discrepancies, test-count differences.')
    expect(instruction).toContain('Only Critical and Major findings block approval or trigger a correction cycle')
    expect(instruction).toContain('never turn the verdict into needs_correction on their own')
  })

  it('prioritizes executable behavior over report wording and separates failed from unavailable verification', () => {
    const instruction = buildVerdictInstruction()
    expect(instruction).toContain('executable tests, the actual implementation behavior, and the acceptance criteria')
    expect(instruction).toContain('Do not repeatedly audit the Executor')
    expect(instruction).toContain('do not reconstruct test counts from source declarations')
    expect(instruction).toContain('Distinguish a failed verification')
    expect(instruction).toContain('from an unavailable verification')
  })

  it('requires a successful evidence retrieval, not just tool availability, for a pass', () => {
    const instruction = buildVerdictInstruction()
    expect(instruction).toContain('Never answer "pass" on tool availability alone')
    expect(instruction).toContain('successfully retrieved evidence')
  })

  it('states the reporting discipline: short summary, bullets, evidence, verified vs reported', () => {
    const instruction = buildVerdictInstruction()
    expect(instruction).toContain('at most 50 words')
    expect(instruction).toContain('Never restate the Executor')
    expect(instruction).toContain('"Verified:"')
    expect(instruction).toContain('"Reported:"')
  })
})

describe('runExecutorJudge', () => {
  const task = textMessage('task-1', 'user', 'Do the thing')

  it('passes the selected language to the Judge task message', async () => {
    const judge = fakeModel({ responses: [{ text: '{"status":"pass","summary":"ok"}', toolEvidence: true }] })
    const record = await runExecutorJudge({
      task,
      ports: basePorts({ judge, seedExecutorOutput: 'existing work', languageName: '简体中文' }),
    })
    expect(record.status).toBe('pass')
    const judgeCalls = (judge.chatStream as ReturnType<typeof vi.fn>).mock.calls
    const judgePrompt = JSON.stringify(judgeCalls[0][0])
    expect(judgePrompt).toContain('简体中文')
    expect(judgePrompt).toContain('Write the summary and every issue in')
  })

  it('defaults the Judge task message language to English', async () => {
    const judge = fakeModel({ responses: [{ text: '{"status":"pass","summary":"ok"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ judge, seedExecutorOutput: 'existing work' }),
    })
    const judgeCalls = (judge.chatStream as ReturnType<typeof vi.fn>).mock.calls
    expect(JSON.stringify(judgeCalls[0][0])).toContain(`Write the summary and every issue in ${EJ_DEFAULT_LANGUAGE_NAME}`)
  })

  it('passes on the first cycle when the Judge approves', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor: fakeModel({ responses: [{ text: 'executor v1', usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } }] }),
        judge: fakeModel({
          responses: [
            { text: '{"status":"pass","summary":"verified"}', toolEvidence: true, usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } },
          ],
        }),
      }),
    })
    expect(record.status).toBe('pass')
    expect(record.cycles).toHaveLength(1)
    expect(record.cycles[0].verdict).toMatchObject({ status: 'pass', summary: 'verified' })
    expect(record.finalText).toBe('executor v1')
    expect(record.executorUsage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      currentContextTokens: 100,
    })
    expect(record.judgeUsage).toEqual({ inputTokens: 50, outputTokens: 10, totalTokens: 60, currentContextTokens: 50 })
    // No gate was configured: the run carries no gate wait.
    expect(record.gateWaitMs).toBe(0)
  })

  it('accumulates per-cycle usage once per call and measures gate waits separately', async () => {
    const executor = fakeModel({
      responses: [
        { text: 'v1', usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } },
        { text: 'v2', usage: { promptTokens: 300, completionTokens: 40, totalTokens: 340 } },
      ],
    })
    const judge = fakeModel({
      responses: [
        { text: '{"status":"needs_correction","issues":["bug"]}' },
        { text: '{"status":"pass","summary":"ok"}', toolEvidence: true },
      ],
    })
    const gateBeforeCorrection = vi.fn(async () => {
      // Simulate a supervised approval that takes measurable wall time.
      await new Promise((resolve) => setTimeout(resolve, 60))
      return 'continue' as const
    })
    const record = await runExecutorJudge({
      task,
      ports: basePorts({ executor, judge, maxCycles: 2, gateBeforeCorrection }),
    })
    expect(record.status).toBe('pass')
    // Two Executor calls: each call's usage counted exactly once (no step/total
    // double count, no per-cycle re-add into the run total).
    expect(record.executorUsage.inputTokens).toBe(400)
    expect(record.executorUsage.outputTokens).toBe(60)
    expect(record.cycles[0].executorUsage.inputTokens).toBe(100)
    expect(record.cycles[1].executorUsage.inputTokens).toBe(300)
    // The gate wait is wall time, reported separately from the run totals.
    expect(gateBeforeCorrection).toHaveBeenCalledTimes(1)
    expect(record.gateWaitMs).toBeGreaterThanOrEqual(50)
    expect(record.totalDurationMs).toBeGreaterThanOrEqual(record.gateWaitMs)
  })

  it('runs correction cycles until the Judge passes, bounded by maxCycles', async () => {
    const executor = fakeModel({
      responses: [
        { text: 'v1' },
        { text: 'v2' },
        { text: 'v3' },
      ],
    })
    const judge = fakeModel({
      responses: [
        { text: '{"status":"needs_correction","issues":["bug A"]}' },
        { text: '{"status":"needs_correction","issues":["bug B"]}' },
        { text: '{"status":"pass","summary":"clean"}', toolEvidence: true },
      ],
    })
    const onCycleStart = vi.fn()
    const record = await runExecutorJudge({
      task,
      ports: basePorts({ executor, judge, maxCycles: 3, onCycleStart }),
    })
    expect(record.status).toBe('pass')
    expect(record.cycles).toHaveLength(3)
    expect(record.cycles.map((cycle) => cycle.verdict?.status)).toEqual([
      'needs_correction',
      'needs_correction',
      'pass',
    ])
    expect(record.finalText).toBe('v3')
    expect(onCycleStart.mock.calls.map((call) => call[0])).toEqual([1, 2, 3])
    // The correction message reached the Executor: its second request carries
    // the issues from the first review.
    const executorCalls = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls
    expect(executorCalls[1][0].some((message: { content?: unknown }) => JSON.stringify(message).includes('bug A'))).toBe(true)
  })

  it('stops at max_cycles when the Judge never passes', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor: fakeModel({ responses: [{ text: 'v1' }, { text: 'v2' }] }),
        judge: fakeModel({ responses: [{ text: '{"status":"needs_correction","issues":["a"]}' }] }),
        maxCycles: 2,
      }),
    })
    expect(record.status).toBe('max_cycles')
    expect(record.cycles).toHaveLength(2)
  })

  it('stops as invalid when the Judge returns a malformed verdict', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor: fakeModel({ responses: [{ text: 'v1' }] }),
        judge: fakeModel({ responses: [{ text: 'I think it looks fine!' }] }),
      }),
    })
    expect(record.status).toBe('invalid')
    expect(record.error).toMatch(/no JSON/i)
    expect(record.cycles).toHaveLength(1)
    expect(record.cycles[0].rawVerdict).toBe('I think it looks fine!')
  })

  it('stops as judge_limit on a subscription 429 without further cycles', async () => {
    const executor = fakeModel({ responses: [{ text: 'v1' }, { text: 'v2' }] })
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor,
        judge: fakeModel({ responses: [{ text: 'x' }], throwAt: 0, throwWith: new ApiError('limited', undefined, 429) }),
        maxCycles: 3,
      }),
    })
    expect(record.status).toBe('judge_limit')
    expect(record.cycles).toHaveLength(1)
    expect((executor.chatStream as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
  })

  it('stops as judge_error on a non-limit provider failure', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor: fakeModel({ responses: [{ text: 'v1' }] }),
        judge: fakeModel({ responses: [{ text: 'x' }], throwAt: 0, throwWith: new Error('upstream exploded') }),
      }),
    })
    expect(record.status).toBe('judge_error')
    expect(record.error).toMatch(/upstream exploded/)
  })

  it('cancels before starting a cycle when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const executor = fakeModel({ responses: [{ text: 'v1' }] })
    const record = await runExecutorJudge({
      task,
      ports: basePorts({ executor, signal: controller.signal }),
    })
    expect(record.status).toBe('cancelled')
    expect(record.cycles).toHaveLength(0)
    expect((executor.chatStream as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('cancels mid-run when the signal aborts during the Executor stream', async () => {
    const controller = new AbortController()
    const executor = {
      ...(fakeModel({ responses: [{ text: 'v1' }] }) as unknown as Record<string, unknown>),
      chatStream: vi.fn(async function* () {
        yield { type: 'text-delta', text: 'partial' } as ModelStreamPart
        controller.abort()
        yield { type: 'text-delta', text: ' more' } as ModelStreamPart
      }),
    } as unknown as ModelInterface
    const record = await runExecutorJudge({
      task,
      ports: basePorts({ executor, signal: controller.signal }),
    })
    expect(record.status).toBe('cancelled')
  })

  it('keeps Executor and Judge contexts separate and cache-identities off', async () => {
    const executor = fakeModel({ responses: [{ text: 'v1' }] })
    const judge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      history: [textMessage('hist-1', 'user', 'earlier context')],
      ports: basePorts({ executor, judge }),
    })
    const executorOptions = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    const judgeOptions = (judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(executorOptions.conversationCacheKey).toBe(false)
    expect(judgeOptions.conversationCacheKey).toBe(false)
    const executorMessages = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][0] as Array<{
      role?: string
      content?: unknown
    }>
    const judgeMessages = (judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][0] as Array<{
      role?: string
      content?: unknown
    }>
    // Executor sees the conversation history; Judge sees only its own fresh context.
    expect(JSON.stringify(executorMessages)).toContain('earlier context')
    expect(JSON.stringify(judgeMessages)).not.toContain('earlier context')
    // The Judge's first message is its system prompt.
    expect(judgeMessages[0]?.role).toBe('system')
    expect(JSON.stringify(judgeMessages[0]?.content)).toContain('judge system')
  })

  it('passes the run-scoped conversationLabel to both roles and omits it when unset', async () => {
    const executor = fakeModel({ responses: [{ text: 'v1' }] })
    const judge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ executor, judge, conversationLabel: 'ej-7-live01' }),
    })
    const executorOptions = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    const judgeOptions = (judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    // One stable identity for the whole run, shared by both roles; the chat's
    // cache key stays off so the conversation snapshot is never touched.
    expect(executorOptions.conversationLabel).toBe('ej-7-live01')
    expect(judgeOptions.conversationLabel).toBe('ej-7-live01')
    expect(executorOptions.conversationCacheKey).toBe(false)
    expect(judgeOptions.conversationCacheKey).toBe(false)

    const bareExecutor = fakeModel({ responses: [{ text: 'v1' }] })
    const bareJudge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ executor: bareExecutor, judge: bareJudge }),
    })
    const bareExecutorOptions = (bareExecutor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    const bareJudgeOptions = (bareJudge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(bareExecutorOptions.conversationLabel).toBeUndefined()
    expect(bareJudgeOptions.conversationLabel).toBeUndefined()
  })

  it('accumulates token usage across cycles per role', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor: fakeModel({ responses: [{ text: 'v1' }, { text: 'v2' }] }),
        judge: fakeModel({
          responses: [{ text: '{"status":"needs_correction","issues":["a"]}' }, { text: '{"status":"pass"}', toolEvidence: true }],
        }),
        maxCycles: 2,
      }),
    })
    expect(record.status).toBe('pass')
    expect(record.executorUsage.totalTokens).toBe(30)
    expect(record.judgeUsage.totalTokens).toBe(30)
  })

  it('downgrades a pass to unverified when the Judge had no verification tools', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        judgeTools: undefined,
        judge: fakeModel({ responses: [{ text: '{"status":"pass","summary":"looks fine"}' }] }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(record.status).toBe('unverified')
    expect(record.error).toMatch(/downgraded/i)
    expect(record.cycles[0].verdict).toMatchObject({ status: 'unverified', summary: 'looks fine' })
  })

  it('tells a tool-less Judge not to answer pass', async () => {
    const judge = fakeModel({ responses: [{ text: '{"status":"unverified","summary":"no tools"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ judgeTools: undefined, judge, seedExecutorOutput: 'existing work' }),
    })
    const judgePrompt = JSON.stringify((judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][0])
    expect(judgePrompt).toContain('verification tools are unavailable')
  })

  it('ends the run on an unverified verdict without correction cycles', async () => {
    const executor = fakeModel({ responses: [{ text: 'v1' }, { text: 'v2' }] })
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        executor,
        judge: fakeModel({ responses: [{ text: '{"status":"unverified","summary":"cannot verify"}' }] }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(record.status).toBe('unverified')
    expect(record.cycles).toHaveLength(1)
    expect(record.cycles[0].verdict).toMatchObject({ status: 'unverified', summary: 'cannot verify' })
    expect((executor.chatStream as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('carries verdict evidence into the cycle record', async () => {
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        judge: fakeModel({
          responses: [
            { text: '{"status":"pass","summary":"ok","evidence":["src/a.ts:12 verified"]}', toolEvidence: true },
          ],
        }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(record.status).toBe('pass')
    expect(record.cycles[0].verdict).toMatchObject({
      status: 'pass',
      evidence: ['src/a.ts:12 verified'],
    })
  })

  it('downgrades a pass to unverified when the Judge never retrieved evidence', async () => {
    // Tool availability alone is not enough: tools are registered but the
    // Judge's stream carries no tool-result at all.
    const record = await runExecutorJudge({
      task,
      ports: basePorts({
        judge: fakeModel({ responses: [{ text: '{"status":"pass","summary":"looks fine"}' }] }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(record.status).toBe('unverified')
    expect(record.error).toMatch(/no successful tool-based evidence retrieval/i)
    expect(record.cycles[0].verdict).toMatchObject({ status: 'unverified', summary: 'looks fine' })
  })

  it('counts only successful tool results as evidence retrievals', async () => {
    const failed = await runExecutorJudge({
      task,
      ports: basePorts({
        judge: fakeModel({
          responses: [
            {
              text: '{"status":"pass","summary":"ok"}',
              toolEvidence: true,
              toolOutput: { error: 'read_file denied outside the workspace' },
            },
          ],
        }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(failed.status).toBe('unverified')

    // A PTC program that bridged zero inner tool calls did not retrieve evidence.
    const noBridge = await runExecutorJudge({
      task,
      ports: basePorts({
        judge: fakeModel({
          responses: [
            {
              text: '{"status":"pass","summary":"ok"}',
              toolEvidence: true,
              toolOutput: { status: 'completed', result: '""', usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 1 } },
            },
          ],
        }),
        seedExecutorOutput: 'existing work',
      }),
    })
    expect(noBridge.status).toBe('unverified')
  })

  it('passes Executor tools and Judge tools to the respective streams', async () => {
    const executorTools = { read_file: { description: 'x' } } as unknown as ToolSet
    const judgeTools = { run_program: { description: 'y' } } as unknown as ToolSet
    const executor = fakeModel({ responses: [{ text: 'v1' }] })
    const judge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ executor, judge, executorTools, judgeTools }),
    })
    expect((executor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1].tools).toBe(executorTools)
    expect((judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1].tools).toBe(judgeTools)
  })

  it('routes judgeProviderOptions to the Judge stream only, never the Executor', async () => {
    // Independent reasoning settings: the Judge carries its reasoning
    // provider options; the Executor keeps its own (empty) options.
    const judgeProviderOptions = { openaiCompatible: { reasoningEffort: 'medium' } }
    const executor = fakeModel({ responses: [{ text: 'v1' }] })
    const judge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ executor, judge, judgeProviderOptions }),
    })
    expect((judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1].providerOptions).toEqual(
      judgeProviderOptions
    )
    expect((executor.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1].providerOptions).toEqual({})
  })

  it('sends empty provider options on the Judge stream when none are configured', async () => {
    const judge = fakeModel({ responses: [{ text: '{"status":"pass"}' }] })
    await runExecutorJudge({
      task,
      ports: basePorts({ judge, seedExecutorOutput: 'existing work' }),
    })
    expect((judge.chatStream as ReturnType<typeof vi.fn>).mock.calls[0][1].providerOptions).toEqual({})
  })
})