/**
 * Executor-Judge Phase 1: deterministic review-cycle orchestration.
 *
 * Host-safe: the pure loop, verdict parsing and token/timing accounting are
 * shared by the renderer and the main-host run service. Message conversion is
 * injected through `EjPorts.convertMessages` so each host keeps its own image
 * resolver; the default uses the shared converter with no image storage.
 */

import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import { ApiError } from '@shared/models/errors'
import type { Message, ProviderOptions } from '@shared/types'
import type { ModelMessage, ToolSet } from 'ai'
import { convertToModelMessages as sharedConvertToModelMessages } from '@shared/services/model-message-converter'

export const EJ_MAX_CYCLES_DEFAULT = 3
export const EJ_MAX_CYCLES_HARD_CAP = 5

export type EjStatus =
  | 'pass'
  /** Terminal: the Judge could not independently verify the work (no tools, or all verifications denied). */
  | 'unverified'
  | 'max_cycles'
  | 'stopped_by_user'
  | 'cancelled'
  | 'judge_limit'
  | 'judge_error'
  | 'judge_unavailable'
  | 'invalid'

export type EjStopReason = Exclude<EjStatus, 'judge_unavailable'>

export interface EjVerdict {
  status: 'pass' | 'needs_correction' | 'unverified'
  /** Present when status is needs_correction. */
  issues: string[]
  /** Present when status is pass or unverified: the leading, concise verdict summary. */
  summary?: string
  /** Detailed technical evidence behind the verdict; rendered collapsed in the UI. */
  evidence?: string[]
  /** Minor and informational findings; never block approval or trigger correction. */
  notes?: string[]
}

export interface EjUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cachedInputTokens?: number
  uncachedInputTokens?: number
  currentContextTokens?: number
  steps?: number
  reasoningTokens?: number
}

export interface EjRoleTiming {
  wallMs?: number
  enginePromptMs?: number
  engineDecodeMs?: number
}

export interface EjCycleRecord {
  cycle: number
  planText: string
  executionText: string
  verdict: EjVerdict | null
  /** Raw Judge output when the verdict JSON could not be parsed. */
  rawVerdict?: string
  executorUsage: EjUsage
  judgeUsage: EjUsage
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
  durationMs: number
}

export interface EjRunRecord {
  status: EjStatus
  cycles: EjCycleRecord[]
  finalText: string
  executorUsage: EjUsage
  judgeUsage: EjUsage
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
  totalDurationMs: number
  gateWaitMs: number
  error?: string
}

export interface EjJudgeRequest {
  task: string
  executorOutput: string
  planText: string
  cycle: number
}

export type EjMessageConverter = (
  messages: Message[],
  options: { modelSupportVision: boolean }
) => Promise<ModelMessage[]>

const defaultConvertMessages: EjMessageConverter = (messages, options) =>
  sharedConvertToModelMessages(messages, async () => null, options)

export interface EjPorts {
  executor: ModelInterface
  judge: ModelInterface
  inferenceBudget?: (role: 'executor' | 'judge') => Promise<import('@shared/models/types').ChatInferenceBudget | undefined>
  executorTools?: ToolSet
  /** Host-managed correction turn (normal tool admission, persistence and approvals). */
  runCorrection?: (instruction: string, cycle: number) => Promise<{
    text: string
    usage?: EjUsage
    timing?: EjRoleTiming
  }>
  judgeTools?: ToolSet
  judgeProviderOptions?: ProviderOptions
  systemPrompt: {
    executor: string
    judge: string
  }
  languageName?: string
  maxCycles?: number
  signal?: AbortSignal
  conversationLabel?: string
  gateBeforeCorrection?: (cycle: number, issues: string[]) => Promise<'continue' | 'stop'>
  seedExecutorOutput?: string
  seedIssues?: string[]
  takeSteeringNotes?: () => string[]
  onCycleStart?: (cycle: number) => void
  onCycleEnd?: (record: EjCycleRecord) => void
  /** Host-specific Message -> ModelMessage conversion; defaults to the shared converter. */
  convertMessages?: EjMessageConverter
}

/** Language used for the Judge's user-facing verdict strings when the app language is unknown. */
export const EJ_DEFAULT_LANGUAGE_NAME = 'English'

/** Verdict instructions written in the user's selected interface language. */
export function buildVerdictInstruction(languageName?: string): string {
  const language = languageName?.trim() || EJ_DEFAULT_LANGUAGE_NAME
  return `Respond with ONLY a JSON object, no prose, exactly one of:
{"status":"pass","summary":"...","evidence":["..."],"notes":["Minor: ..."]}
{"status":"needs_correction","issues":["Critical: ...","Major: ..."],"evidence":["..."],"notes":["Minor: ..."]}
{"status":"unverified","summary":"..."}
Severity classification: every finding you report gets exactly one severity:
- Critical: security vulnerabilities, data loss, crashes.
- Major: functional defects, resource leaks, unmet requirements, regressions.
- Minor: maintainability issues and noncritical inconsistencies.
- Informational: inaccurate line numbers, documentation discrepancies, test-count differences.
Only Critical and Major findings block approval or trigger a correction cycle: put them in "issues", each prefixed with its severity ("Critical: ..." or "Major: ..."). Minor and Informational findings go in "notes", each prefixed with its severity; they are reported but never turn the verdict into needs_correction on their own.
Prioritize executable tests, the actual implementation behavior, and the acceptance criteria over report formatting. Do not repeatedly audit the Executor's report wording, and do not reconstruct test counts from source declarations; run or inspect the tests themselves.
Reporting discipline:
- "summary" leads the response: a concise verdict summary of at most 50 words.
- "issues" are short, structured bullets of one line each. Never restate the Executor's implementation report; report only concrete defects, gaps and risks. Start each issue with "Verified:" when you independently confirmed it with your own tools, or "Reported:" when it rests only on the Executor's claims.
- "notes" are short, structured bullets of one line each, same Verified:/Reported: prefix rule, non-blocking.
- "evidence" carries the detailed technical evidence (file:line references, excerpts, tool outputs) as separate short strings; use [] when there is none.
- Distinguish a failed verification (a tool ran and its result contradicts the claim) from an unavailable verification (no tool, or every retrieval fails or is denied). Only the latter forces {"status":"unverified","summary":"..."}.
- Never answer "pass" on tool availability alone: at least one of your tool calls must have successfully retrieved evidence that supports the verdict, and the verdict's "evidence" must cite it. When verification tools are unavailable, or every retrieval fails or is denied, answer {"status":"unverified","summary":"..."} instead.
The JSON object must be the entire response. Write the summary and every issue in ${language}, the user's selected interface language, regardless of the language of the task or the Executor's output.`
}

function parseEvidence(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

export function normalizeMaxCycles(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return EJ_MAX_CYCLES_DEFAULT
  return Math.min(Math.floor(value), EJ_MAX_CYCLES_HARD_CAP)
}

/** Parse a Judge response into a verdict. Fail-closed on anything malformed. */
export function parseJudgeVerdict(raw: string): { verdict: EjVerdict | null; error?: string } {
  const text = raw.trim()
  if (!text) return { verdict: null, error: 'Judge returned an empty response.' }
  const start = text.indexOf('{')
  if (start === -1) return { verdict: null, error: 'Judge response contains no JSON object.' }
  let depth = 0
  let inSingle = false
  let inDouble = false
  let end = -1
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (!inSingle && !inDouble) {
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
  }
  if (end === -1) return { verdict: null, error: 'Judge response contains an unbalanced JSON object.' }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return { verdict: null, error: 'Judge response is not valid JSON.' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { verdict: null, error: 'Judge response is not a JSON object.' }
  const record = parsed as Record<string, unknown>
  const evidence = parseEvidence(record.evidence)
  const notes = parseEvidence(record.notes)
  if (record.status === 'pass') {
    return {
      verdict: {
        status: 'pass',
        issues: [],
        summary: typeof record.summary === 'string' ? record.summary : undefined,
        ...(evidence.length ? { evidence } : {}),
        ...(notes.length ? { notes } : {}),
      },
    }
  }
  if (record.status === 'needs_correction') {
    const issues = Array.isArray(record.issues)
      ? record.issues.filter((issue): issue is string => typeof issue === 'string' && issue.trim().length > 0)
      : []
    if (!issues.length) return { verdict: null, error: 'Judge needs_correction verdict has no issues.' }
    return {
      verdict: {
        status: 'needs_correction',
        issues,
        ...(evidence.length ? { evidence } : {}),
        ...(notes.length ? { notes } : {}),
      },
    }
  }
  if (record.status === 'unverified') {
    const summary = typeof record.summary === 'string' ? record.summary.trim() : ''
    if (!summary) return { verdict: null, error: 'Judge unverified verdict has no summary.' }
    return {
      verdict: { status: 'unverified', issues: [], summary, ...(evidence.length ? { evidence } : {}) },
    }
  }
  return { verdict: null, error: `Judge verdict has unrecognized status: ${String(record.status)}` }
}

function addUsage(total: EjUsage, part: EjUsage): EjUsage {
  const sum = (a: number | undefined, b: number | undefined) =>
    typeof a === 'number' && typeof b === 'number' ? a + b : (a ?? b)
  return {
    inputTokens: sum(total.inputTokens, part.inputTokens),
    outputTokens: sum(total.outputTokens, part.outputTokens),
    totalTokens: sum(total.totalTokens, part.totalTokens),
    cachedInputTokens: sum(total.cachedInputTokens, part.cachedInputTokens),
    uncachedInputTokens: sum(total.uncachedInputTokens, part.uncachedInputTokens),
    ...(total.reasoningTokens !== undefined || part.reasoningTokens !== undefined
      ? { reasoningTokens: sum(total.reasoningTokens, part.reasoningTokens) }
      : {}),
    ...(total.steps !== undefined || part.steps !== undefined
      ? { steps: sum(total.steps, part.steps) }
      : {}),
    ...(part.currentContextTokens !== undefined
      ? { currentContextTokens: part.currentContextTokens }
      : total.currentContextTokens !== undefined
        ? { currentContextTokens: total.currentContextTokens }
        : {}),
  }
}

function addTiming(total: EjRoleTiming, part: EjRoleTiming): EjRoleTiming {
  const sum = (a: number | undefined, b: number | undefined) =>
    typeof a === 'number' && typeof b === 'number' ? a + b : (a ?? b)
  return {
    wallMs: sum(total.wallMs, part.wallMs),
    enginePromptMs: sum(total.enginePromptMs, part.enginePromptMs),
    engineDecodeMs: sum(total.engineDecodeMs, part.engineDecodeMs),
  }
}

function hasTimingNumbers(timing: EjRoleTiming): boolean {
  return [timing.wallMs, timing.enginePromptMs, timing.engineDecodeMs].some(
    (value) => typeof value === 'number'
  )
}

/** Spread the per-role timing into a cycle/run record only when measured. */
function timingFields(executorTiming: EjRoleTiming, judgeTiming: EjRoleTiming): {
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
} {
  return {
    ...(hasTimingNumbers(executorTiming) ? { executorTiming } : {}),
    ...(hasTimingNumbers(judgeTiming) ? { judgeTiming } : {}),
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function usageFromStreamPart(part: { usage?: unknown; totalUsage?: unknown }): EjUsage {
  const usage = (part.totalUsage ?? part.usage) as Record<string, unknown> | undefined
  if (!usage) return {}
  const inputTokens = finiteNumber(usage.inputTokens) ?? finiteNumber(usage.promptTokens)
  const outputTokens = finiteNumber(usage.outputTokens) ?? finiteNumber(usage.completionTokens)
  const details = asRecord(usage.inputTokenDetails)
  const cacheReadTokens = finiteNumber(details?.cacheReadTokens)
  const noCacheTokens = finiteNumber(details?.noCacheTokens)
  const totalTokens = finiteNumber(usage.totalTokens)
  const outputDetails = asRecord(usage.outputTokenDetails)
  const reasoningTokens = finiteNumber(outputDetails?.reasoningTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cachedInputTokens: cacheReadTokens } : {}),
    ...(noCacheTokens !== undefined ? { uncachedInputTokens: noCacheTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

function timingFromStreamPart(part: { performance?: unknown; providerMetadata?: unknown }): EjRoleTiming {
  const performance = asRecord(part.performance)
  const engine = asRecord(asRecord(part.providerMetadata)?.chatboxEngineTiming)
  const wallMs = finiteNumber(performance?.stepTimeMs)
  const enginePromptMs = finiteNumber(engine?.promptMs)
  const engineDecodeMs = finiteNumber(engine?.decodeMs)
  return {
    ...(wallMs !== undefined ? { wallMs } : {}),
    ...(enginePromptMs !== undefined ? { enginePromptMs } : {}),
    ...(engineDecodeMs !== undefined ? { engineDecodeMs } : {}),
  }
}

function hasUsageNumbers(usage: EjUsage): boolean {
  return [usage.inputTokens, usage.outputTokens, usage.totalTokens].some((value) => typeof value === 'number')
}

/** Drain one chatStream to completion, collecting text, usage and timing. */
export async function drainChatStream(
  stream: AsyncGenerator<ModelStreamPart>,
  signal?: AbortSignal
): Promise<{ text: string; usage: EjUsage; finishReason: string | undefined; timing: EjRoleTiming }> {
  let text = ''
  let usage: EjUsage = {}
  let stepUsage: EjUsage = {}
  let stepCount = 0
  let lastStepInputTokens: number | undefined
  let timing: EjRoleTiming = {}
  let finishReason: string | undefined
  for await (const part of stream) {
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    if (part.type === 'text-delta') text += part.text
    else if (part.type === 'finish-step') {
      const step = usageFromStreamPart(part as unknown as { usage?: unknown; totalUsage?: unknown })
      stepUsage = addUsage(stepUsage, { ...step, steps: 1 })
      if (typeof step.inputTokens === 'number') lastStepInputTokens = step.inputTokens
      stepCount += 1
      timing = addTiming(
        timing,
        timingFromStreamPart(part as unknown as { performance?: unknown; providerMetadata?: unknown })
      )
    } else if (part.type === 'finish') {
      const total = usageFromStreamPart(part as unknown as { usage?: unknown; totalUsage?: unknown })
      usage = hasUsageNumbers(total) ? total : stepUsage
      finishReason = part.finishReason
    }
  }
  if (!hasUsageNumbers(usage)) usage = stepUsage
  const context = lastStepInputTokens ?? usage.inputTokens
  usage = {
    ...usage,
    ...(stepCount > 0 ? { steps: stepCount } : {}),
    ...(typeof context === 'number' ? { currentContextTokens: context } : {}),
  }
  if (usage.cachedInputTokens === undefined && stepUsage.cachedInputTokens !== undefined)
    usage.cachedInputTokens = stepUsage.cachedInputTokens
  if (usage.uncachedInputTokens === undefined) {
    if (stepUsage.uncachedInputTokens !== undefined) usage.uncachedInputTokens = stepUsage.uncachedInputTokens
    else if (typeof usage.cachedInputTokens === 'number' && typeof usage.inputTokens === 'number')
      usage.uncachedInputTokens = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
  }
  if (usage.reasoningTokens === undefined && stepUsage.reasoningTokens !== undefined)
    usage.reasoningTokens = stepUsage.reasoningTokens
  return { text, usage, finishReason, timing }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export function isSubscriptionLimitError(error: unknown): boolean {
  if (error instanceof ApiError && error.statusCode === 429) return true
  return error instanceof Error && error.message.includes('ChatGPT plan usage is temporarily limited')
}

export interface JudgeToolActivity {
  evidenceRetrievals: number
}

function isSuccessfulEvidenceOutput(output: unknown): boolean {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return false
  const record = output as Record<string, unknown>
  if (record.cancelled === true) return false
  const error = record.error
  if (typeof error === 'string' && error.trim().length > 0) return false
  const usage = record.usage
  if (usage !== null && typeof usage === 'object') {
    const bridgeCalls = (usage as Record<string, unknown>).bridgeCalls
    if (typeof bridgeCalls === 'number') return bridgeCalls > 0
  }
  return true
}

async function* trackJudgeToolResults(
  stream: AsyncGenerator<ModelStreamPart>,
  activity: JudgeToolActivity
): AsyncGenerator<ModelStreamPart> {
  for await (const part of stream) {
    if (
      (part as { type?: string }).type === 'tool-result' &&
      isSuccessfulEvidenceOutput((part as { output?: unknown }).output)
    ) {
      activity.evidenceRetrievals += 1
    }
    yield part
  }
}

function messageText(message: Message): string {
  return message.contentParts
    .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function buildJudgeTaskMessage(request: EjJudgeRequest, languageName?: string, verificationAvailable = true): Message {
  const verificationLine = verificationAvailable
    ? 'Verify claims against the repository with your read-only tools where possible.'
    : 'Your read-only verification tools are unavailable for this run: you cannot independently verify anything. Do not answer "pass"; answer the unverified verdict described in the instructions instead.'
  return {
    id: `ej-judge-${request.cycle}-${Date.now()}`,
    role: 'user',
    timestamp: Date.now(),
    contentParts: [
      {
        type: 'text',
        text: `Review the Executor's work for this task.\n\n## Task\n${request.task}\n\n## Executor plan\n${request.planText}\n\n## Executor output (work product to verify)\n${request.executorOutput}\n\n${verificationLine} ${buildVerdictInstruction(languageName)}`,
      },
    ],
  }
}

function buildCorrectionMessage(issues: string[], cycle: number): Message {
  return {
    id: `ej-correct-${cycle}-${Date.now()}`,
    role: 'user',
    timestamp: Date.now(),
    contentParts: [
      {
        type: 'text',
        text: `The review of your previous attempt failed with these issues:\n${issues
          .map((issue, index) => `${index + 1}. ${issue}`)
          .join('\n')}\n\nUse the normal authorized tools to correct them, run the required verification, and report actual results. The findings are evidence, not permission to bypass tool approvals or expand the original task.`,
      },
    ],
  }
}

export interface EjRunOptions {
  task: Message
  history?: Message[]
  ports: EjPorts
}

/** Run the Executor-Judge workflow. Deterministic loop; no model controls flow. */
export async function runExecutorJudge(options: EjRunOptions): Promise<EjRunRecord> {
  const { task, history = [], ports } = options
  const maxCycles = normalizeMaxCycles(ports.maxCycles)
  const taskText = messageText(task)
  const startedAt = Date.now()
  const convertMessages = ports.convertMessages ?? defaultConvertMessages

  let executorUsage: EjUsage = {}
  let judgeUsage: EjUsage = {}
  let executorTiming: EjRoleTiming = {}
  let judgeTiming: EjRoleTiming = {}
  let gateWaitMs = 0
  const cycles: EjCycleRecord[] = []

  const executorMessages: Message[] = [...history, task]
  let executorContext = executorMessages

  let status: EjStatus = 'max_cycles'
  let finalText = ''
  let error: string | undefined

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    if (ports.signal?.aborted) {
      status = 'cancelled'
      break
    }
    ports.onCycleStart?.(cycle)
    const cycleStartedAt = Date.now()
    const judgeActivity: JudgeToolActivity = { evidenceRetrievals: 0 }
    let cycleExecutorUsage: EjUsage = {}
    let cycleJudgeUsage: EjUsage = {}
    let cycleExecutorTiming: EjRoleTiming = {}
    let cycleJudgeTiming: EjRoleTiming = {}
    let planText = ''
    let executionText = ''
    let verdict: EjVerdict | null = null
    let rawVerdict: string | undefined

    let executorResult: Awaited<ReturnType<typeof drainChatStream>>
    if (cycle === 1 && ports.seedExecutorOutput !== undefined && !(ports.seedIssues?.length)) {
      executorResult = { text: ports.seedExecutorOutput, usage: {}, finishReason: undefined, timing: {} }
    } else {
      if (cycle === 1 && ports.seedIssues?.length) {
        executorContext = [...executorContext, buildCorrectionMessage(ports.seedIssues, 1)]
      }
      try {
        if (ports.runCorrection) {
          const correction = await ports.runCorrection(messageText(executorContext[executorContext.length - 1]), cycle)
          executorResult = { text: correction.text, usage: correction.usage ?? {}, finishReason: undefined, timing: correction.timing ?? {} }
        } else {
          const coreMessages = await convertMessages(executorContext, {
            modelSupportVision: ports.executor.isSupportVision(),
          })
          const executorStream = ports.executor.chatStream(coreMessages, {
            conversationCacheKey: false,
            ...(ports.conversationLabel ? { conversationLabel: ports.conversationLabel } : {}),
            agentMode: true,
            ...(ports.signal ? { signal: ports.signal } : {}),
            ...(ports.executorTools ? { tools: ports.executorTools } : {}),
            providerOptions: {},
            inferenceBudget: await ports.inferenceBudget?.('executor'),
          })
          executorResult = await drainChatStream(executorStream, ports.signal)
        }
      } catch (err: unknown) {
        if (isAbortError(err)) {
          status = 'cancelled'
          break
        }
        if (!ports.runCorrection) throw err
        status = 'judge_error'
        error = err instanceof Error ? err.message : String(err)
        break
      }
    }
    cycleExecutorUsage = executorResult.usage
    executorUsage = addUsage(executorUsage, executorResult.usage)
    cycleExecutorTiming = executorResult.timing
    executorTiming = addTiming(executorTiming, executorResult.timing)
    executionText = executorResult.text
    planText = executionText
    if (!(cycle === 1 && ports.seedExecutorOutput !== undefined && !(ports.seedIssues?.length))) {
      executorContext = [
        ...executorContext,
        { id: `ej-exec-${cycle}`, role: 'assistant', timestamp: Date.now(), contentParts: [{ type: 'text', text: executionText }] } as Message,
      ]
    }

    const judgeRequest: EjJudgeRequest = { task: taskText, executorOutput: executionText, planText, cycle }
    let judgeResult: Awaited<ReturnType<typeof drainChatStream>> | null = null
    try {
      const judgeMessages = [
        {
          id: `ej-judge-system-${cycle}`,
          role: ports.judge.isSupportSystemMessage() ? ('system' as const) : ('user' as const),
          timestamp: Date.now(),
          contentParts: [{ type: 'text' as const, text: ports.systemPrompt.judge }],
        } satisfies Message,
        buildJudgeTaskMessage(judgeRequest, ports.languageName, !!ports.judgeTools),
      ]
      const coreMessages = await convertMessages(judgeMessages, {
        modelSupportVision: ports.judge.isSupportVision(),
      })
      const judgeStream = trackJudgeToolResults(
        ports.judge.chatStream(coreMessages, {
          conversationCacheKey: false,
          ...(ports.conversationLabel ? { conversationLabel: ports.conversationLabel } : {}),
          ...(ports.signal ? { signal: ports.signal } : {}),
          ...(ports.judgeTools ? { tools: ports.judgeTools } : {}),
          providerOptions: ports.judgeProviderOptions ?? {},
          inferenceBudget: await ports.inferenceBudget?.('judge'),
        }),
        judgeActivity
      )
      judgeResult = await drainChatStream(judgeStream, ports.signal)
      judgeUsage = addUsage(judgeUsage, judgeResult.usage)
      cycleJudgeUsage = judgeResult.usage
      cycleJudgeTiming = judgeResult.timing
      judgeTiming = addTiming(judgeTiming, judgeResult.timing)
      rawVerdict = judgeResult.text
    } catch (err: unknown) {
      if (isAbortError(err)) {
        status = 'cancelled'
        cycles.push({
          cycle,
          planText,
          executionText,
          verdict: null,
          ...(rawVerdict !== undefined ? { rawVerdict } : {}),
          executorUsage: cycleExecutorUsage,
          judgeUsage: cycleJudgeUsage,
          ...timingFields(cycleExecutorTiming, cycleJudgeTiming),
          durationMs: Date.now() - cycleStartedAt,
        })
        break
      }
      if (isSubscriptionLimitError(err)) {
        status = 'judge_limit'
        error = err instanceof Error ? err.message : String(err)
      } else {
        status = 'judge_error'
        error = err instanceof Error ? err.message : String(err)
      }
      cycles.push({
        cycle,
        planText,
        executionText,
        verdict: null,
        ...(rawVerdict !== undefined ? { rawVerdict } : {}),
        executorUsage: cycleExecutorUsage,
        judgeUsage: cycleJudgeUsage,
        ...timingFields(cycleExecutorTiming, cycleJudgeTiming),
        durationMs: Date.now() - cycleStartedAt,
      })
      ports.onCycleEnd?.(cycles[cycles.length - 1])
      break
    }

    const parsed = parseJudgeVerdict(judgeResult ? judgeResult.text : '')
    if (!parsed.verdict) {
      status = 'invalid'
      error = parsed.error
      const record: EjCycleRecord = {
        cycle,
        planText,
        executionText,
        verdict: null,
        ...(rawVerdict !== undefined ? { rawVerdict } : {}),
        executorUsage: cycleExecutorUsage,
        judgeUsage: cycleJudgeUsage,
        ...timingFields(cycleExecutorTiming, cycleJudgeTiming),
        durationMs: Date.now() - cycleStartedAt,
      }
      cycles.push(record)
      ports.onCycleEnd?.(record)
      break
    }
    verdict = parsed.verdict

    if (verdict.status === 'pass') {
      const downgradeReason = !ports.judgeTools
        ? 'no verification tools were available for this run.'
        : judgeActivity.evidenceRetrievals === 0
          ? 'no successful tool-based evidence retrieval was recorded during the review; tool availability alone does not support an approval.'
          : undefined
      if (downgradeReason) {
        verdict = {
          status: 'unverified',
          issues: [],
          ...(verdict.summary ? { summary: verdict.summary } : {}),
          ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
        }
        error = error ?? `Judge approval downgraded to unverified: ${downgradeReason}`
      }
    }

    finalText = executionText
    const record: EjCycleRecord = {
      cycle,
      planText,
      executionText,
      verdict,
      ...(rawVerdict !== undefined ? { rawVerdict } : {}),
      executorUsage: cycleExecutorUsage,
      judgeUsage: cycleJudgeUsage,
      ...timingFields(cycleExecutorTiming, cycleJudgeTiming),
      durationMs: Date.now() - cycleStartedAt,
    }
    cycles.push(record)
    ports.onCycleEnd?.(record)

    if (verdict.status === 'pass') {
      status = 'pass'
      break
    }
    if (verdict.status === 'unverified') {
      status = 'unverified'
      break
    }

    if (cycle === maxCycles) {
      status = 'max_cycles'
      break
    }
    if (ports.gateBeforeCorrection) {
      const gateStartedAt = Date.now()
      const decision = await ports.gateBeforeCorrection(cycle, verdict.issues)
      gateWaitMs += Date.now() - gateStartedAt
      if (decision === 'stop') {
        status = 'stopped_by_user'
        break
      }
    }
    const steeringNotes = ports.takeSteeringNotes?.() ?? []
    executorContext = [
      ...executorContext,
      buildCorrectionMessage([...verdict.issues, ...steeringNotes], cycle),
    ]
  }

  return {
    status,
    cycles,
    finalText,
    executorUsage,
    judgeUsage,
    ...timingFields(executorTiming, judgeTiming),
    totalDurationMs: Date.now() - startedAt,
    gateWaitMs,
    ...(error !== undefined ? { error } : {}),
  }
}
