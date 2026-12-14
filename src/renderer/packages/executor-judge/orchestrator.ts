/**
 * Executor-Judge Phase 1: deterministic review-cycle orchestration.
 *
 * The runtime alternates two roles with separate model instances:
 * - Executor: the session's currently selected model. Full tool surface.
 * - Judge: any configured provider/model (including ChatGPT Subscription).
 *   Read-only toolset (see judge-tools.ts), fresh context per review.
 *
 * Workflow per cycle (1..maxCycles):
 *   plan -> execute -> review -> correct -> validate
 * The orchestrator is a plain deterministic loop: no model decides control
 * flow. The Judge returns structured JSON; a malformed verdict is a
 * fail-closed `invalid` stop (never an implicit approval). The loop ends on
 * `pass`, `unverified`, `max_cycles`, `cancelled`, `judge_limit`,
 * `judge_error`, `judge_unavailable` or `invalid`. A `pass` is only ever
 * emitted when the Judge actually had verification tools: without them a
 * pass verdict is downgraded to `unverified` (fail-closed approval rule).
 *
 * - Boundaries kept clean:
 * - Nothing in this module touches the session store or persists anything;
 *   it consumes injected ports and returns a run record.
 * - Executor and Judge get separate chat streams, separate system prompts and
 *   `conversationCacheKey: false` on both sides so neither role's side task
 *   replaces the conversation's Lamina cache snapshot.
 * - Token accounting per role keeps the five quantities distinct (verified
 *   live against the engine monitor, 2026-12-08): cumulative input (sum of
 *   every step's full request prompt), the current context (the LAST step's
 *   prompt - never a loop sum), cached input (engine prompt-cache hits),
 *   uncached input (what the engine actually processed) and generated output.
 *   The loop total from the `finish` part wins over the per-step accumulation;
 *   the two are never summed together (double-count guard).
 * - Duration accounting per role separates wall time (engine queue waits
 *   included) from engine prefill/decode time, and the run record separates
 *   total wall time from supervised-mode user gate waits.
 */

import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import { ApiError } from '@shared/models/errors'
import type { Message, ProviderOptions } from '@shared/types'
import type { ToolSet } from 'ai'
import { convertToModelMessages } from '@/packages/model-calls/message-utils'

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
  /**
   * Minor and informational findings (maintainability issues, noncritical
   * inconsistencies, inaccurate line numbers, documentation discrepancies,
   * test-count differences). Reported for visibility; never block approval
   * and never trigger a correction cycle on their own.
   */
  notes?: string[]
}

export interface EjUsage {
  /**
   * Cumulative input: the sum of every step's FULL request prompt. An agent
   * step re-sends its whole context, so this is the loop sum (billing truth),
   * not the size of any one request. For a single-step run it equals the
   * current context.
   */
  inputTokens?: number
  /** Generated (completion) tokens. */
  outputTokens?: number
  totalTokens?: number
  /**
   * Cached input: prompt tokens the engine served from its prompt cache
   * (summed per-step cache hits). A subset of `inputTokens`, never additive
   * with it: cached + uncached === inputTokens.
   */
  cachedInputTokens?: number
  /**
   * Uncached input: prompt tokens the engine actually processed fresh
   * (inputTokens - cachedInputTokens).
   */
  uncachedInputTokens?: number
  /**
   * Current context: the prompt size of the LAST model step - the exact
   * context the engine saw at the end of the drain. Never a loop sum.
   */
  currentContextTokens?: number
  /** Number of model steps this usage aggregates. */
  steps?: number
  /**
   * Reasoning (thinking) tokens generated. A SUBSET of `outputTokens` for
   * providers that report the split (the SDK's outputTokenDetails), never
   * additive with it; undefined when the provider does not report details.
   */
  reasoningTokens?: number
}

/**
 * Per-role duration accounting, aggregated from the per-step SDK performance
 * and engine timing metadata. `wallMs` includes engine queue waits and client
 * tool execution; the engine fields are pure compute (prefill / decode).
 */
export interface EjRoleTiming {
  /** Wall time across all of this role's model steps (sum of SDK step times). */
  wallMs?: number
  /** Engine prefill time (sum of per-request prompt_ms). */
  enginePromptMs?: number
  /** Engine decode time (sum of per-request predicted_ms). */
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
  /** Per-role duration breakdown for this cycle (omitted when unmeasured). */
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
  /**
   * Wall time of the cycle (Executor + Judge + verdict parsing). Supervised
   * gate waits are NOT included: the record is pushed before the gate runs.
   */
  durationMs: number
}

export interface EjRunRecord {
  status: EjStatus
  cycles: EjCycleRecord[]
  /** Final Executor answer text after the last cycle. */
  finalText: string
  executorUsage: EjUsage
  judgeUsage: EjUsage
  /** Per-role duration breakdown for the whole run (omitted when unmeasured). */
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
  /**
   * Wall time of the whole run, including supervised-mode gate waits and
   * inter-call overhead. Active work time is totalDurationMs - gateWaitMs;
   * model time is the per-role timing breakdown.
   */
  totalDurationMs: number
  /** Time the run spent waiting for a supervised approval decision. */
  gateWaitMs: number
  error?: string
}

export interface EjJudgeRequest {
  task: string
  /** Task context shown to the Judge (files, commands, prior executor output). */
  executorOutput: string
  planText: string
  cycle: number
}

export interface EjPorts {
  /** Executor role: the session's currently selected model. */
  executor: ModelInterface
  /** Judge role: any configured provider/model. */
  judge: ModelInterface
  inferenceBudget?: (role: 'executor' | 'judge') => Promise<import('@shared/models/types').ChatInferenceBudget | undefined>
  /** Tools offered to the Executor for this run (may include run_program). */
  executorTools?: ToolSet
  /** Read-only Judge toolset built by buildJudgeToolset. */
  judgeTools?: ToolSet
  /**
   * Reasoning provider options for the Judge's requests (built from the
   * Judge's reasoning-effort setting for the Judge's provider+model). Never
   * applied to the Executor: the two roles keep independent reasoning
   * settings. Undefined sends no reasoning parameters.
   */
  judgeProviderOptions?: ProviderOptions
  systemPrompt: {
    executor: string
    judge: string
  }
  /**
   * The user's selected interface language (native name, e.g. Simplified Chinese) for the
   * Judge's user-facing verdict strings (pass summary, issues). Optional;
   * verdict instructions default to English.
   */
  languageName?: string
  maxCycles?: number
  signal?: AbortSignal
  /**
   * One stable engine conversation identity for the whole review run, shared
   * by Executor and Judge. Engines that register conversations per identity
   * (Lamina) would otherwise mint a new user-visible conversation per side
   * request (each side context opens differently). Never the chat's own id:
   * a side run must not join or replace the conversation's cache snapshot.
   */
  conversationLabel?: string
  /**
   * Called before each correction cycle (Phase 2 supervised mode and pause
   * control). Resolve 'continue' to run the correction; 'stop' to end the run
   * with status 'stopped_by_user'. Never called after the last allowed cycle.
   */
  gateBeforeCorrection?: (cycle: number, issues: string[]) => Promise<'continue' | 'stop'>
  /**
   * Review-first entry (Phase 2): when provided, cycle 1 reviews this existing
   * Executor output instead of calling the Executor, so a completed reply can
   * be reviewed without re-running it. Corrections still call the Executor.
   */
  seedExecutorOutput?: string
  /**
   * Correction-first entry (Phase 2, manual override): with a non-empty list,
   * cycle 1 does NOT review the seed; it feeds these issues to the Executor as
   * a correction message and runs it, so a manual "fix these" request corrects
   * before anything is re-reviewed.
   */
  seedIssues?: string[]
  /**
   * User steering notes (Phase 2). Called before each correction message is
   * built; returned notes are appended to the Judge issues for that cycle.
   */
  takeSteeringNotes?: () => string[]
  onCycleStart?: (cycle: number) => void
  onCycleEnd?: (record: EjCycleRecord) => void
}

/** Language used for the Judge's user-facing verdict strings when the app language is unknown. */
export const EJ_DEFAULT_LANGUAGE_NAME = 'English'

/**
 * Verdict instructions. The summary and issue strings are user-facing UI text,
 * so they must be written in the language the user selected in Settings
 * (native name), defaulting to English, regardless of the task language.
 */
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

/** Filter a raw evidence array down to non-empty strings. */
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
  // Tolerate a fenced block or leading prose by extracting the balanced {...}
  // object that starts at the first `{`. Trailing prose after the closing brace
  // is ignored. Unbalanced or trailing-garbage JSON is rejected.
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
    // Reasoning tokens accumulate like every other quantity; the finish-total
    // vs per-step precedence is resolved in drainChatStream, never by adding
    // the two together here.
    ...(total.reasoningTokens !== undefined || part.reasoningTokens !== undefined
      ? { reasoningTokens: sum(total.reasoningTokens, part.reasoningTokens) }
      : {}),
    ...(total.steps !== undefined || part.steps !== undefined
      ? { steps: sum(total.steps, part.steps) }
      : {}),
    // The current context is a point-in-time measurement, never a sum: the
    // newest measurement wins, an absent one keeps the previous.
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

/** Narrow an unknown value to a plain record (undefined for anything else). */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function usageFromStreamPart(part: { usage?: unknown; totalUsage?: unknown }): EjUsage {
  // The AI SDK TextStreamPart puts the whole-loop LanguageModelUsage on the
  // `finish` part as `totalUsage` and the per-step usage on `finish-step`
  // parts as `usage`. Synthetic/harness streams may instead carry `usage` on
  // `finish`; read whichever field is present. Cast through unknown: the
  // SDK's part unions do not always type these fields.
  const usage = (part.totalUsage ?? part.usage) as Record<string, unknown> | undefined
  if (!usage) return {}
  const inputTokens = finiteNumber(usage.inputTokens) ?? finiteNumber(usage.promptTokens)
  const outputTokens = finiteNumber(usage.outputTokens) ?? finiteNumber(usage.completionTokens)
  // The SDK carries the cache split on inputTokenDetails: cacheReadTokens is
  // the cached prefix, noCacheTokens what the engine processed fresh. Legacy
  // or detail-less providers leave both undefined (reconciled from what exists).
  const details = asRecord(usage.inputTokenDetails)
  const cacheReadTokens = finiteNumber(details?.cacheReadTokens)
  const noCacheTokens = finiteNumber(details?.noCacheTokens)
  const totalTokens = finiteNumber(usage.totalTokens)
  // Reasoning tokens ride on outputTokenDetails (a subset of outputTokens,
  // never added to it). Providers without the split leave it undefined.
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

/**
 * Per-step duration from one `finish-step` part: the SDK's measured step wall
 * time plus the engine's own prefill/decode timing metadata (the same
 * chatboxEngineTiming the main generation path merges onto message usage).
 */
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
  // Per-step fallback: the `finish` part carries the loop total as
  // `totalUsage`, but a stream that errors or aborts before it still has the
  // usage of the steps already consumed on their `finish-step` parts.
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
      // Double-count guard: `finish.totalUsage` is ALREADY the sum of every
      // step's usage (the SDK accumulates it); the per-step accumulation is
      // only a fallback for streams that die before the finish part. The two
      // are alternatives, never addends.
      usage = hasUsageNumbers(total) ? total : stepUsage
      finishReason = part.finishReason
    }
  }
  if (!hasUsageNumbers(usage)) usage = stepUsage
  // Quantities the loop total does not carry: the step count and the current
  // context. With no finish-step parts at all, the whole input is one
  // request's prompt, so the context equals the input.
  const context = lastStepInputTokens ?? usage.inputTokens
  usage = {
    ...usage,
    ...(stepCount > 0 ? { steps: stepCount } : {}),
    ...(typeof context === 'number' ? { currentContextTokens: context } : {}),
  }
  // Cached/uncached reconciliation: prefer the loop total's details; fall back
  // to the per-step sum; derive uncached when the provider reports only the
  // cached share. cached + uncached always equals inputTokens afterwards.
  if (usage.cachedInputTokens === undefined && stepUsage.cachedInputTokens !== undefined)
    usage.cachedInputTokens = stepUsage.cachedInputTokens
  if (usage.uncachedInputTokens === undefined) {
    if (stepUsage.uncachedInputTokens !== undefined) usage.uncachedInputTokens = stepUsage.uncachedInputTokens
    else if (typeof usage.cachedInputTokens === 'number' && typeof usage.inputTokens === 'number')
      usage.uncachedInputTokens = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
  }
  // Same precedence rule for the reasoning split: the loop total's detail
  // wins; the per-step accumulation is only the fallback for streams that
  // never reached the finish part.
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

/**
 * Per-review Judge tool activity. A pass is an approval and requires that the
 * Judge actually retrieved evidence successfully: tool availability alone does
 * not qualify (fail-closed verification rule).
 */
export interface JudgeToolActivity {
  /** Successful tool results observed during this review cycle. */
  evidenceRetrievals: number
}

/**
 * True when a tool-result output counts as a successful evidence retrieval:
 * no error payload, not cancelled, and - for a PTC run_program result - at
 * least one inner tool call actually bridged (bridgeCalls > 0), so a program
 * that completed without touching a tool never qualifies.
 */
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

/**
 * Pass-through wrapper that counts successful tool-result parts on the Judge's
 * stream. Purely observational: every part is yielded unchanged, so text and
 * token accounting in drainChatStream are untouched.
 */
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
          .join('\n')}\n\nCorrect them and produce the final work product.`,
      },
    ],
  }
}

export interface EjRunOptions {
  task: Message
  /** Conversation history before the task (already converted context messages are NOT reused; the runtime keeps its own fresh contexts). */
  history?: Message[]
  ports: EjPorts
}

/**
 * Run the Executor-Judge workflow. Deterministic loop; no model controls flow.
 * Resolves with a complete run record; never throws for judge failures
 * (they become stop reasons), except for Executor failures, which abort the run.
 */
export async function runExecutorJudge(options: EjRunOptions): Promise<EjRunRecord> {
  const { task, history = [], ports } = options
  const maxCycles = normalizeMaxCycles(ports.maxCycles)
  const taskText = messageText(task)
  const startedAt = Date.now()

  let executorUsage: EjUsage = {}
  let judgeUsage: EjUsage = {}
  let executorTiming: EjRoleTiming = {}
  let judgeTiming: EjRoleTiming = {}
  // Supervised approval waits are wall time the run did no work in; they are
  // measured separately so totalDurationMs - gateWaitMs is the active time.
  let gateWaitMs = 0
  const cycles: EjCycleRecord[] = []

  // The Executor's conversation: history + task + plan/output/correction turns.
  // Kept as internal messages; converted fresh per request with the Executor's
  // own converter, so its context is fully separate from the Judge's.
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

    // --- plan + execute (one Executor call with tools; plan is its reasoning
    // text before tool work, the final text is the work product) ---
    let executorResult: Awaited<ReturnType<typeof drainChatStream>>
    if (cycle === 1 && ports.seedExecutorOutput !== undefined && !(ports.seedIssues?.length)) {
      // Review-first: the work product already exists; only reviews and
      // corrections spend Executor tokens.
      executorResult = { text: ports.seedExecutorOutput, usage: {}, finishReason: undefined, timing: {} }
    } else {
      if (cycle === 1 && ports.seedIssues?.length) {
        // Correction-first (manual override): the seed issues replace the
        // review step for cycle 1.
        executorContext = [...executorContext, buildCorrectionMessage(ports.seedIssues, 1)]
      }
      try {
        // Read the live context: cycle 1 may have appended a correction message
        // (seedIssues) just above.
        const coreMessages = await convertToModelMessages(executorContext, {
          modelSupportVision: ports.executor.isSupportVision(),
        })
        const executorStream = ports.executor.chatStream(coreMessages, {
          // Separate cache identity: this side run must never replace the
          // conversation's Lamina snapshot with the orchestration's context.
          // The run-scoped label keeps every side request inside ONE stable
          // conversation instead of a new hashed one per request.
          conversationCacheKey: false,
          ...(ports.conversationLabel ? { conversationLabel: ports.conversationLabel } : {}),
          agentMode: true,
          ...(ports.signal ? { signal: ports.signal } : {}),
          ...(ports.executorTools ? { tools: ports.executorTools } : {}),
          providerOptions: {},
          inferenceBudget: await ports.inferenceBudget?.('executor'),
        })
        executorResult = await drainChatStream(executorStream, ports.signal)
      } catch (err: unknown) {
        if (isAbortError(err)) {
          status = 'cancelled'
          break
        }
        throw err
      }
    }
    cycleExecutorUsage = executorResult.usage
    executorUsage = addUsage(executorUsage, executorResult.usage)
    cycleExecutorTiming = executorResult.timing
    executorTiming = addTiming(executorTiming, executorResult.timing)
    executionText = executorResult.text
    planText = executionText // Phase 1: the Executor's full response is plan + product.
    // The seeded output is already the conversation's last assistant message;
    // re-appending it would duplicate the work product in the correction context.
    if (!(cycle === 1 && ports.seedExecutorOutput !== undefined && !(ports.seedIssues?.length))) {
      executorContext = [
        ...executorContext,
        { id: `ej-exec-${cycle}`, role: 'assistant', timestamp: Date.now(), contentParts: [{ type: 'text', text: executionText }] } as Message,
      ]
    }

    // --- review (fresh Judge context per review) ---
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
      const coreMessages = await convertToModelMessages(judgeMessages, {
        modelSupportVision: ports.judge.isSupportVision(),
      })
      const judgeStream = trackJudgeToolResults(
        ports.judge.chatStream(coreMessages, {
          // Separate cache identity from the Executor and from the conversation;
          // same run-scoped label as the Executor's calls (one conversation/run).
          conversationCacheKey: false,
          ...(ports.conversationLabel ? { conversationLabel: ports.conversationLabel } : {}),
          ...(ports.signal ? { signal: ports.signal } : {}),
          ...(ports.judgeTools ? { tools: ports.judgeTools } : {}),
          // Judge-only reasoning parameters. The Executor keeps its own
          // (empty) options: the two roles' reasoning settings are independent.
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

    // Fail-closed approval rule: a pass is only an approval when the Judge
    // actually retrieved verification evidence successfully. Tool availability
    // alone does not qualify: without tools the review is a text-only opinion,
    // and with tools but zero successful retrievals the verdict is unbacked.
    // Both downgrade to 'unverified', even if the model ignored the
    // unverified instruction.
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

    // --- correct: feed issues (plus any user steering notes) back into the Executor ---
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