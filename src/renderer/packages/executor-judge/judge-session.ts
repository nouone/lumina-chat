/**
 * Executor-Judge Phase 2: per-session review controller.
 *
 * Bridges the Phase 1 deterministic orchestrator to the live app:
 * - resolves the Executor (the session's own model) and the Judge (any
 *   configured provider/model, including ChatGPT Subscription) through the
 *   same getModel() path every other call site uses;
 * - builds the read-only Judge toolset (PTC run_program over read-only file
 *   tools) through the desktop platform bridge;
 * - exposes manual / supervised / autonomous review semantics with plan
 *   approval, pause/resume at review boundaries, steering notes, cancellation
 *   and a manual-override entry point;
 * - reports progress as `executor-judge` message content parts through an
 *   injected update callback, so the timeline renders Executor and Judge
 *   activity distinctly without the controller owning any store.
 *
 * The controller never mutates messages or settings itself; callers wire
 * onPartUpdate to their message-update path.
 */

import type { ExecutorJudgeMode } from '@chatbox/core/domain/settings/settings-schema'
import { SystemProviders } from '@shared/defaults'
import { getModel } from '@shared/models'
import type { ModelInterface } from '@shared/models/types'
import type { Message, ProviderModelInfo, ProviderOptions, SessionSettings } from '@shared/types'
import { getModelSettings } from '@shared/utils/model_settings'
import {
  getReasoningControlCapabilities,
  getReasoningControlOptions,
  getReasoningProviderOptions,
  type ReasoningControlLevel,
  resolveJudgeReasoningLevel,
} from '@shared/utils/reasoning-control'
import type { ToolSet } from 'ai'
import { createModelDependencies } from '@/adapters'
import { languageNameMap } from '@/i18n/locales'
import { startInferenceRequest } from '@/packages/inference-scheduling'
import { createToolAdmission } from '@/packages/model-calls/tool-admission'
import { buildFilesystemTools } from '@/packages/model-calls/toolsets/filesystem'
import { enrichModelsFromRegistry } from '@/packages/model-registry/enrich'
import platform from '@/platform'
import { initializeRunLedger, runHistoryEnabled } from '@/stores/run-history'
import { createRunInferenceBudget } from '@/stores/run-inference-budget'
import { settingsStore } from '@/stores/settingsStore'
import { classifyJudgeRunCommand } from './command-policy'
import { buildRunCommandTool } from '@/packages/model-calls/toolsets/run-command'
import { buildJudgeToolset } from './judge-tools'
import { convertToModelMessages as rendererConvertToModelMessages } from '@/packages/model-calls/message-utils'
import {
  type EjPorts,
  type EjRoleTiming,
  type EjRunRecord,
  type EjUsage,
  normalizeMaxCycles,
  runExecutorJudge,
} from './orchestrator'
import { buildJudgeSystemPrompt } from '@shared/executor-judge/prompt'
import {
  buildRunLabel,
  resolveJudgeSelection,
  resolveSessionMaxCycles,
} from '@shared/executor-judge/selection'

export { buildJudgeSystemPrompt, resolveJudgeSelection, resolveSessionMaxCycles }

export type { ExecutorJudgeMode }

export interface JudgePartUpdate {
  runId: string
  mode: ExecutorJudgeMode
  status:
    | 'running'
    | 'awaiting_approval'
    | 'pass'
    | 'unverified'
    | 'max_cycles'
    | 'stopped_by_user'
    | 'cancelled'
    | 'judge_limit'
    | 'judge_error'
    | 'invalid'
  cycle: number
  maxCycles: number
  issues?: string[]
  summary?: string
  /** Detailed technical evidence behind the verdict; rendered collapsed in the UI. */
  evidence?: string[]
  /** Minor and informational findings; reported without blocking. */
  notes?: string[]
  error?: string
  judgeModel?: string
  /**
   * The reasoning effort level the Judge actually ran with (only set when the
   * Judge's provider+model supports reasoning control). Rendered in the review
   * footer so the run's effective thinking setting is visible.
   */
  judgeReasoningEffort?: ReasoningControlLevel
  executorUsage?: EjUsage
  judgeUsage?: EjUsage
  /** Per-role duration breakdown (wall vs engine prefill/decode). */
  executorTiming?: EjRoleTiming
  judgeTiming?: EjRoleTiming
}

export interface JudgeReviewRequest {
  sessionId: string
  replyId?: string
  /** The user task text the Executor was working on. */
  taskText: string
  /** The Executor work product to review (an existing assistant reply). */
  executorText: string
  /** Automatic reviews opt into workspace access only when the reply used tools. */
  allowWorkspaceTools?: boolean
  /** Conversation before the task, converted fresh inside the orchestrator. */
  history?: Message[]
  /** Override the cycle bound for this run; unset uses the runtime default. */
  maxCycles?: number
  onPartUpdate: (update: JudgePartUpdate) => void
}

/** Injectable seams so tests run without models, platforms or stores. */
export interface JudgeRuntimeDeps {
  createExecutor: () => Promise<ModelInterface>
  /**
   * Resolves the Judge model plus its review-run extras: the display label
   * and, when the Judge's provider+model supports reasoning control, the
   * effective reasoning level and the provider options that carry it on the
   * wire. Reasoning stays Judge-only: the Executor's options are untouched.
   */
  createJudge: () => Promise<{
    model: ModelInterface
    label: string
    reasoningEffort?: ReasoningControlLevel
    providerOptions?: ProviderOptions
  }>
  buildJudgeTools?: () => Promise<ToolSet | undefined>
  runCorrection?: (instruction: string, anchor: string | undefined, signal: AbortSignal, autonomous: boolean) =>
    Promise<{ replyId: string; text: string; usage?: EjUsage }>
  /**
   * Removes the run's temporary engine-side conversation once the run ends
   * (every terminal status, including cancel and error). The default implementation
   * addresses the engine's cache-delete route through the conversation-cache
   * integration; tests inject their own.
   */
  deleteRunConversation?: (sessionId: string, label: string) => Promise<void>
}

/**
 * The run's engine-side conversation label: exactly 8 pill-safe characters.
 * Lamina treats an 8-character lamina_conversation_id as its own canonical id
 * (conversation_titles.cpp: conversation_hash) - no registry entry is issued -
 * and the cache-delete route only addresses ids of at most 8 characters, so this
 * shape is what makes the run's temporary cache entries deletable on termination.
 * Uniqueness: a time fragment plus the per-controller run counter, so a new run
 * never resumes a previous run's parked snapshot under the same identity.
 */

/** The user's selected interface language for Judge verdict text; defaults to English. */
function resolveUiLanguageName(): string {
  try {
    return languageNameMap[settingsStore.getState().getSettings().language] || 'English'
  } catch {
    return 'English'
  }
}

const DEFAULT_MODE: ExecutorJudgeMode = 'supervised'

/**
 * The Judge model's registry entry, from the same sources buildJudgeLabel
 * reads: the provider's stored (enriched, user-editable) model list, falling
 * back to the provider definition's default models. Missing entries yield
 * undefined; capability detection then falls back to model-id logic alone.
 */
function resolveJudgeModelInfo(providerId: string, modelId: string): ProviderModelInfo | undefined {
  interface NamedModel {
    modelId: string
    nickname?: string
  }
  interface NamedProvider {
    id: string
    defaultSettings?: { models?: NamedModel[] }
  }
  try {
    const state = settingsStore.getState() as unknown as {
      customProviders?: NamedProvider[]
      providers?: Record<string, { models?: ProviderModelInfo[] }>
    }
    const base: NamedProvider | undefined = [
      ...(SystemProviders() as NamedProvider[]),
      ...(state.customProviders ?? []),
    ].find((provider) => provider.id === providerId)
    const models =
      state.providers?.[providerId]?.models ?? (base?.defaultSettings?.models as ProviderModelInfo[] | undefined) ?? []
    return models.find((model) => model.modelId === modelId)
  } catch {
    return undefined
  }
}

/**
 * Resolve the Judge's reasoning configuration for a provider+model pair:
 * - the effective level: the per-chat override, then the global default, then
 *   Medium when the model offers it, otherwise 'default' (send nothing);
 * - the provider options carrying that level on the wire, built by the shared
 *   per-provider writers (Lamina/Strata, OpenRouter, OpenAI, ChatGPT
 *   Subscription, Anthropic, ...); undefined for models without reasoning
 *   control, so nothing reasoning-shaped is ever sent.
 */
export function resolveJudgeReasoning(
  settings: SessionSettings | undefined,
  provider: string,
  modelId: string
): { level?: ReasoningControlLevel; providerOptions?: ProviderOptions } {
  const configuredModel = resolveJudgeModelInfo(provider, modelId) ?? { modelId }
  const [modelInfo] = enrichModelsFromRegistry([configuredModel], provider)
  if (!getReasoningControlCapabilities(provider, modelInfo).supported) return {}
  const options = getReasoningControlOptions(provider, modelInfo)
  let configured = settings?.executorJudge?.judgeReasoningEffort
  if (configured === undefined) {
    // The per-chat settings snapshot the global defaults at creation time, but
    // a session created before a global default was set has no snapshot copy;
    // reading the live global keeps the UI's displayed default honest.
    try {
      configured = settingsStore.getState().getSettings().executorJudge?.judgeReasoningEffort
    } catch {
      configured = undefined
    }
  }
  const level = resolveJudgeReasoningLevel(configured, options)
  const providerOptions = getReasoningProviderOptions(provider, modelInfo, level, undefined)
  return { level, ...(providerOptions ? { providerOptions } : {}) }
}

async function resolveModel(provider: string, modelId: string): Promise<ModelInterface> {
  const global = settingsStore.getState().getSettings()
  const modelSettings = getModelSettings(global, provider, modelId)
  const dependencies = await createModelDependencies()
  return getModel(modelSettings, global, { uuid: '' }, dependencies)
}

/**
 * Friendly Judge label for the review card: the model's nickname from the
 * provider's model list (when defined) and the provider's display name.
 * Custom providers use UUIDs as ids, which must never leak into the UI.
 * Unresolvable pieces fall back to the raw ids: the label is display-only and
 * must never block a review.
 */
export function buildJudgeLabel(providerId: string, modelId: string): string {
  interface NamedModel {
    modelId: string
    nickname?: string
  }
  interface NamedProvider {
    id: string
    name?: string
    defaultSettings?: { models?: NamedModel[] }
  }
  let providerName = ''
  let modelName = modelId
  try {
    const state = settingsStore.getState() as unknown as {
      customProviders?: NamedProvider[]
      providers?: Record<string, { models?: NamedModel[] }>
    }
    const base: NamedProvider | undefined = [
      ...(SystemProviders() as NamedProvider[]),
      ...(state.customProviders ?? []),
    ].find((provider) => provider.id === providerId)
    providerName = base?.name?.trim() ?? ''
    const models = state.providers?.[providerId]?.models ?? base?.defaultSettings?.models ?? []
    const nickname = models.find((model) => model.modelId === modelId)?.nickname?.trim()
    if (nickname) modelName = nickname
  } catch {
    // Display-only; fall through to the raw ids.
  }
  if (providerName && providerName !== providerId) return `${modelName} (${providerName})`
  return modelName
}

export class JudgeSessionController {
  private abort: AbortController | null = null
  private runId = 0
  private steeringNotes: string[] = []
  private gateResolvers: Array<(decision: 'continue' | 'stop') => void> = []
  private paused = false
  private pausedResolvers: Array<() => void> = []
  private busy = false
  private depsOverride: JudgeRuntimeDeps | null = null
  private sessionSettings: SessionSettings = {}

  get isRunning(): boolean {
    return this.busy
  }

  get isPaused(): boolean {
    return this.paused
  }

  setDeps(deps: JudgeRuntimeDeps | null): void {
    this.depsOverride = deps
  }

  /** Settings the default runtime resolves models from; set before start(). */
  setSessionSettings(settings: SessionSettings): void {
    this.sessionSettings = settings
  }

  /**
   * Start a review of an existing Executor output.
   * - manual: one review cycle; findings only. Corrections run via correct().
   * - supervised: bounded loop, but every correction waits for approve()/reject().
   * - autonomous: bounded loop without pauses.
   */
  async review(request: JudgeReviewRequest & { mode?: ExecutorJudgeMode }): Promise<EjRunRecord | null> {
    const mode = request.mode ?? DEFAULT_MODE
    if (mode === 'manual') {
      return this.runOnce(request, mode, { maxCycles: 1, gated: false })
    }
    return this.runOnce(request, mode, {
      maxCycles: request.maxCycles ?? resolveSessionMaxCycles(this.sessionSettings),
      gated: mode === 'supervised',
    })
  }

  /** Manual override: run correction cycles over the reviewed output with the given issues. */
  async correct(request: JudgeReviewRequest & { issues: string[]; maxCycles?: number }): Promise<EjRunRecord | null> {
    return this.runOnce(request, 'manual', {
      maxCycles: request.maxCycles ?? resolveSessionMaxCycles(this.sessionSettings),
      gated: false,
      seedIssues: request.issues,
    })
  }

  private budgetReplyId?: string

  cancelExpiredReview(replyId: string) {
    if (this.budgetReplyId === replyId) this.cancel()
  }

  private async runOnce(
    request: JudgeReviewRequest,
    mode: ExecutorJudgeMode,
    options: { maxCycles: number; gated: boolean; seedIssues?: string[] }
  ): Promise<EjRunRecord | null> {
    if (this.busy) return null
    // Judge reviews take a provider slot for the duration of the review loop;
    // the Judge's own provider wins over the session's default provider.
    const providerId = resolveJudgeSelection(this.sessionSettings).provider ?? 'default'
    const slot = startInferenceRequest(providerId, 'judge')
    try {
      // Wait for scheduler admission before dispatching the review loop, so
      // the configured concurrency limit is actually enforced. The busy flag
      // stays unset while queued, so a cancel-before-admission rejection
      // propagates cleanly through the existing finally cleanup.
      await slot.whenRunning()
      return await this.runReviewCycles(request, mode, options)
    } finally {
      slot.markTerminated()
    }
  }

  private async runReviewCycles(
    request: JudgeReviewRequest,
    mode: ExecutorJudgeMode,
    options: { maxCycles: number; gated: boolean; seedIssues?: string[] }
  ): Promise<EjRunRecord | null> {
    this.busy = true
    this.steeringNotes = []
    this.paused = false
    const controller = new AbortController()
    this.abort = controller
    const runId = buildRunLabel(++this.runId)
    const maxCycles = normalizeMaxCycles(options.maxCycles)
    let lastCycle = 0

    const emit = (update: Omit<JudgePartUpdate, 'runId' | 'mode' | 'maxCycles'>) => {
      request.onPartUpdate({ runId, mode, maxCycles, ...update })
    }

    const deps = this.depsOverride ?? defaultDeps(this.sessionSettings, request.sessionId, request.replyId)
    const setup = await (async () => {
      try {
        const [executor, judge] = await Promise.all([deps.createExecutor(), deps.createJudge()])
        const judgeTools = request.allowWorkspaceTools === false ? undefined : await deps.buildJudgeTools?.()
        const ledger =
          !this.depsOverride && request.replyId && runHistoryEnabled ? await initializeRunLedger() : undefined
        const linked =
          ledger && request.replyId ? await ledger.findByReply(request.sessionId, request.replyId) : undefined
        if (linked?.budgetStop) return undefined
        const tracked = linked?.status === 'completed' ? linked : undefined
        if (tracked && (!ledger || !(await ledger.beginReview(tracked.id)))) return undefined
        if (linked && !tracked && (mode !== 'manual' || Object.keys(linked.limits ?? {}).length > 0)) return undefined
        return { executor, judge, judgeTools, ledger, tracked }
      } catch (error) {
        this.busy = false
        this.abort = null
        throw error
      }
    })()
    if (!setup) {
      this.busy = false
      this.abort = null
      return null
    }
    const { executor, judge, judgeTools, ledger, tracked } = setup
    this.budgetReplyId = tracked?.replyId
    let correctionAnchor = request.replyId
    emit({
      status: 'running',
      cycle: 1,
      judgeModel: judge.label,
      ...(judge.reasoningEffort ? { judgeReasoningEffort: judge.reasoningEffort } : {}),
    })

    const gate = options.gated
      ? async (_cycle: number, issues: string[]) => {
          if (tracked) await ledger?.setStatus(tracked.id, 'waiting', undefined, true)
          emit({ status: 'awaiting_approval', cycle: lastCycle || 1, issues })
          // Pause holds the gate both before and after a decision arrives, so
          // an approve() issued while paused still waits for resume().
          const waitForResume = async () => {
            while (this.paused && !controller.signal.aborted) {
              await new Promise<void>((resolve) => this.pausedResolvers.push(resolve))
            }
          }
          await waitForResume()
          if (controller.signal.aborted) return 'stop'
          const decision = await new Promise<'continue' | 'stop'>((resolve) => this.gateResolvers.push(resolve))
          await waitForResume()
          if (controller.signal.aborted) return 'stop'
          if (
            decision === 'continue' &&
            tracked?.replyId &&
            ledger &&
            !(await ledger.resumeRun([request.sessionId, tracked.replyId])).allowed
          )
            return 'stop'
          emit({ status: 'running', cycle: lastCycle || 1 })
          return decision
        }
      : undefined

    // Verdict text is user-facing UI: pin it to the language selected in Settings.
    const languageName = resolveUiLanguageName()
    const ports: EjPorts = {
      executor,
      judge: judge.model,
      inferenceBudget: tracked?.replyId
        ? async (role) => {
            const selection = role === 'judge' ? resolveJudgeSelection(this.sessionSettings) : this.sessionSettings
            const { provider, modelId } = selection
            if (!request.replyId || !provider || !modelId) return
            const globalSettings = settingsStore.getState().getSettings()
            return createRunInferenceBudget(
              request.sessionId,
              request.replyId,
              provider,
              modelId,
              globalSettings.providers?.[provider]?.apiHost
            )
          }
        : undefined,
      // Judge-only reasoning parameters; the Executor's chatStream keeps its
      // own empty options, so the roles' reasoning settings stay independent.
      ...(judge.providerOptions ? { judgeProviderOptions: judge.providerOptions } : {}),
      systemPrompt: { executor: '', judge: buildJudgeSystemPrompt(languageName) },
      convertMessages: (messages, options) => rendererConvertToModelMessages(messages, options),
      languageName,
      maxCycles,
      signal: controller.signal,
      // One stable conversation identity for this review run: without it each
      // side request opens a different context and the engine registers a new
      // user-visible conversation per request (confirmed live 2026-12-08).
      ...(runId ? { conversationLabel: runId } : {}),
      seedExecutorOutput: request.executorText,
      ...(options.seedIssues?.length ? { seedIssues: options.seedIssues } : {}),
      ...(judgeTools ? { judgeTools } : {}),
      ...(deps.runCorrection ? { runCorrection: async (instruction: string) => {
        // A new managed correction is its own run. Do not silently reset a
        // finite budget attached to the original reviewed run.
        if (tracked && Object.keys(tracked.limits ?? {}).length) {
          throw new Error('Correction blocked: this review has a finite shared run budget. Submit the correction as a new task explicitly.')
        }
        const result = await deps.runCorrection!(instruction, correctionAnchor, controller.signal, mode === 'autonomous')
        correctionAnchor = result.replyId
        return result
      } } : {}),
      ...(gate ? { gateBeforeCorrection: gate } : {}),
      takeSteeringNotes: () => {
        const notes = this.steeringNotes
        this.steeringNotes = []
        return notes
      },
      onCycleStart: (cycle) => {
        lastCycle = cycle
      },
      onCycleEnd: (record) => {
        lastCycle = record.cycle
        const verdict = record.verdict
        emit({
          status: 'running',
          cycle: record.cycle,
          ...(verdict?.status === 'needs_correction' ? { issues: verdict.issues } : {}),
          ...(verdict && (verdict.status === 'pass' || verdict.status === 'unverified')
            ? { summary: verdict.summary }
            : {}),
          ...(verdict?.evidence?.length ? { evidence: verdict.evidence } : {}),
          ...(verdict?.notes?.length ? { notes: verdict.notes } : {}),
          executorUsage: record.executorUsage,
          judgeUsage: record.judgeUsage,
          ...(record.executorTiming ? { executorTiming: record.executorTiming } : {}),
          ...(record.judgeTiming ? { judgeTiming: record.judgeTiming } : {}),
          judgeModel: judge.label,
          ...(judge.reasoningEffort ? { judgeReasoningEffort: judge.reasoningEffort } : {}),
        })
      },
    }

    let record: EjRunRecord
    try {
      record = await runExecutorJudge({
        task: {
          id: `${runId}-task`,
          role: 'user',
          timestamp: Date.now(),
          contentParts: [{ type: 'text', text: request.taskText }],
        },
        ...(request.history ? { history: request.history } : {}),
        ports,
      })
    } finally {
      this.busy = false
      this.abort = null
      this.gateResolvers = []
      this.pausedResolvers = []
      this.paused = false
      this.budgetReplyId = undefined
      if (tracked) await ledger?.setStatus(tracked.id, 'completed')
      // The run's engine-side conversation is temporary: drop it now that no
      // request can extend it. Detached - a slow or refused deletion must not
      // hold up the review result - and deleteRunConversation never rejects.
      void deps.deleteRunConversation?.(request.sessionId, runId).catch(() => {})
    }

    emit({
      status: mapStopStatus(record.status),
      cycle: record.cycles.length || 1,
      ...(record.cycles.at(-1)?.verdict?.status === 'needs_correction'
        ? { issues: record.cycles.at(-1)!.verdict!.issues }
        : {}),
      ...(record.status === 'pass' || record.status === 'unverified'
        ? { summary: record.cycles.at(-1)?.verdict?.summary }
        : {}),
      ...(record.cycles.at(-1)?.verdict?.evidence?.length ? { evidence: record.cycles.at(-1)!.verdict!.evidence } : {}),
      ...(record.cycles.at(-1)?.verdict?.notes?.length ? { notes: record.cycles.at(-1)!.verdict!.notes } : {}),
      ...(record.error ? { error: record.error } : {}),
      executorUsage: record.executorUsage,
      judgeUsage: record.judgeUsage,
      ...(record.executorTiming ? { executorTiming: record.executorTiming } : {}),
      ...(record.judgeTiming ? { judgeTiming: record.judgeTiming } : {}),
      judgeModel: judge.label,
      ...(judge.reasoningEffort ? { judgeReasoningEffort: judge.reasoningEffort } : {}),
    })
    return record
  }

  /** User steering: appended to the issues of the next correction cycle. */
  steer(note: string): boolean {
    const trimmed = note.trim()
    if (!trimmed || !this.busy) return false
    this.steeringNotes.push(trimmed)
    return true
  }

  /** Supervised-mode approval: run the pending correction cycle. */
  approve(): boolean {
    const resolver = this.gateResolvers.shift()
    if (!resolver) return false
    resolver('continue')
    return true
  }

  /** Supervised-mode rejection / manual override: stop after the current review. */
  reject(): boolean {
    const resolver = this.gateResolvers.shift()
    if (!resolver) return false
    resolver('stop')
    return true
  }

  pause(): boolean {
    if (!this.busy || this.paused) return false
    this.paused = true
    return true
  }

  resume(): boolean {
    if (!this.paused) return false
    this.paused = false
    const resolvers = this.pausedResolvers
    this.pausedResolvers = []
    for (const resolve of resolvers) resolve()
    return true
  }

  cancel(): boolean {
    if (!this.busy) return false
    this.abort?.abort()
    // Release a parked gate so the run unwinds instead of hanging on the promise.
    const resolvers = this.gateResolvers
    this.gateResolvers = []
    for (const resolve of resolvers) resolve('stop')
    if (this.paused) this.resume()
    return true
  }
}

function mapStopStatus(status: string): JudgePartUpdate['status'] {
  switch (status) {
    case 'pass':
      return 'pass'
    case 'unverified':
      return 'unverified'
    case 'max_cycles':
      return 'max_cycles'
    case 'stopped_by_user':
      return 'stopped_by_user'
    case 'cancelled':
      return 'cancelled'
    case 'judge_limit':
      return 'judge_limit'
    case 'judge_error':
      return 'judge_error'
    case 'invalid':
      return 'invalid'
    default:
      return 'judge_error'
  }
}

/** Default runtime: session model as Executor; configured Judge; read-only Judge tools. */
function defaultDeps(sessionSettings: SessionSettings, sessionId: string, replyId?: string): JudgeRuntimeDeps {
  return {
    createExecutor: async () => {
      const provider = sessionSettings.provider ?? ''
      const modelId = sessionSettings.modelId ?? ''
      if (!provider || !modelId) throw new Error('Session model is not configured.')
      return resolveModel(provider, modelId)
    },
    createJudge: async () => {
      const selection = resolveJudgeSelection(sessionSettings)
      if (!selection.provider || !selection.modelId) throw new Error('Judge model is not configured.')
      const reasoning = resolveJudgeReasoning(sessionSettings, selection.provider, selection.modelId)
      return {
        model: await resolveModel(selection.provider, selection.modelId),
        label: buildJudgeLabel(selection.provider, selection.modelId),
        ...(reasoning.level ? { reasoningEffort: reasoning.level } : {}),
        ...(reasoning.providerOptions ? { providerOptions: reasoning.providerOptions } : {}),
      }
    },
    buildJudgeTools: async () => buildDefaultJudgeToolset(sessionSettings.workingDirectories, sessionId, replyId),
    runCorrection: async (instruction, anchor, signal, autonomous) => {
      const { withSessionGenerationLock } = await import('@chatbox/core/generation')
      const { rendererApplication } = await import('@/app/renderer-application')
      const { guardSessionAction } = await import('@/stores/session/action-guard')
      const { submitNewUserMessageUnlocked } = await import('@/stores/session/messages')
      const { stopMessageGeneration } = await import('@/stores/session/generation-cancellation')
      const { createMessage } = await import('@shared/types')
      const { getMessageText } = await import('@shared/utils/message')
      return withSessionGenerationLock(sessionId, async () => {
        signal.throwIfAborted()
        const tail = await rendererApplication.sessions.readSessionTranscriptWindow({ sessionId, origin: 'tail', limit: 1 })
        if (!anchor || tail?.messages.at(-1)?.message.id !== anchor ||
            !(await guardSessionAction(sessionId, 'submit-message'))) {
          throw new Error('Correction blocked: the conversation changed or another turn needs attention.')
        }
        signal.throwIfAborted()
        const user = createMessage('user', instruction)
        user.suppressDesktopAutoRead = true
        let correctionReplyId: string | undefined
        const cancel = () => {
          if (correctionReplyId) void stopMessageGeneration(sessionId, correctionReplyId).catch(console.error)
        }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          await submitNewUserMessageUnlocked(sessionId, {
            newUserMsg: user,
            needGenerating: true,
            runOrigin: autonomous ? 'autonomous' : 'interactive',
            onReplyReady: (id) => {
              correctionReplyId = id
              if (signal.aborted) cancel()
            },
          })
          signal.throwIfAborted()
          if (!correctionReplyId) throw new Error('Correction was not admitted as a managed run.')
          const saved = (await rendererApplication.sessions.readSessionMessages({
            sessionId, messageIds: [correctionReplyId],
          }))?.messages[0]
          if (!saved || saved.generating || saved.error || saved.finishReason === 'tool-call-paused' || saved.finishReason === 'canceled' ||
              saved.contentParts.some((part) => part.type === 'tool-call' && part.state === 'paused')) {
            throw new Error('Correction did not settle successfully. Check the chat for pending tool approvals or generation errors.')
          }
          return { replyId: saved.id, text: getMessageText(saved, true, false), usage: saved.usage }
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      })
    },
    deleteRunConversation: async (sessionId, label) => {
      // Dynamic: keeps the store/platform chain out of unit tests that inject
      // their own seams, and out of any bundle path that never reviews.
      const { conversationCacheSync } = await import('@/packages/conversation-cache')
      await conversationCacheSync.deleteRunConversation(sessionId, label)
    },
  }
}

/**
 * Desktop read-only Judge toolset: PTC run_program over read-only file tools
 * plus a policy-gated run_command. The Judge executes commands headless with
 * no interactive approval boundary (Full Access), so every command is gated
 * by the two-tier Judge command policy instead of an approval pause. Returns
 * undefined off desktop or when the PTC bridge is unavailable; the Judge then
 * reviews text-only.
 *
 * Search boundary: file searches are confined at the tool runtime to the
 * session's user-granted working directories (the same workspace the Executor
 * is bound to), enforced lexically here and authoritatively in the main
 * process (realpath + junction walk). No granted directories means an empty
 * root set: every search is denied, so a headless review can never fan out
 * into profile directories, OneDrive placeholder trees or the filesystem root
 * (both observed in live logs before this boundary existed).
 */
/**
 * Exported for direct testing of the workspace-inheritance wiring: the Judge
 * boundary roots ARE the Executor session's granted working directories.
 */
export async function buildDefaultJudgeToolset(
  workingDirectories?: string[],
  sessionId?: string,
  replyId?: string
): Promise<ToolSet | undefined> {
  if (!platform?.sandboxPtcExec || !platform.sandboxPtcAttach) return undefined
  // Inherit the Executor's authorized working directories: the boundary roots
  // ARE the session's granted directories. Empty means no workspace is
  // authorized, and every tool call is denied fail-closed. The same list is
  // disclosed to the Judge in its contract so it searches the real roots
  // instead of probing the filesystem for them.
  const boundary = { roots: workingDirectories ?? [] }
  const built = buildFilesystemTools({ boundary })
  const admission = createToolAdmission({ sessionId, replyId, judge: true, autonomous: true })
  // Headless review: no sandbox is started for the Judge, and commands run
  // directly on the host under the two-tier command policy (read-only
  // inspection plus verification commands that may write build artifacts).
  const commandPlatform = (await platform.getPlatform()) ?? 'win32'
  const runCommand = buildRunCommandTool({
    sessionId: sessionId ?? 'judge-review',
    platform: commandPlatform,
    workingDirectories: boundary.roots,
    approvalMode: 'full_access',
    requestSmartApproval: async () => 'full_access',
  })
  const ptc = buildJudgeToolset({
    context: {
      exec: (params) => platform.sandboxPtcExec!(params),
      attach: (params) => platform.sandboxPtcAttach!(params),
      ...(platform.sandboxPtcCancel ? { cancel: (params) => platform.sandboxPtcCancel!(params) } : {}),
      onBridgeRequest: (callback) => platform.onPtcBridgeRequest!(callback),
      sendBridgeResponse: (message) => platform.sandboxPtcBridgeResponse!(message),
      sendBridgeResume: (message) => platform.sandboxPtcBridgeResume!(message),
    },
    // read_file comes from the same boundary-confined filesystem toolset: it is
    // a host-bounded read there (the code-execution toolset it usually delegates
    // to would need a sandbox this read-only toolset must never start). Writes
    // are simply not part of the surface: PTC bridges exactly read_file,
    // search_files and run_command, and run_command is gated by the two-tier
    // Judge command policy before it reaches execution.
    tools: {
      ...(built.judgeReadFile ? { read_file: admission.wrap('read_file', built.judgeReadFile) } : {}),
      search_files: admission.wrap('search_files', built.tools.search_files),
      run_command: admission.wrap('run_command', runCommand.tool),
    },
    classifyRunCommand: classifyJudgeRunCommand,
    workspaceRoots: boundary.roots,
  })
  return admission.tools(ptc.tools)
}

// --- Per-session registry ---

const controllers = new Map<string, JudgeSessionController>()

export function cancelTrackedJudgeReview(sessionId: string, replyId: string): void {
  controllers.get(sessionId)?.cancelExpiredReview(replyId)
}

export function getJudgeSessionController(sessionId: string): JudgeSessionController {
  let controller = controllers.get(sessionId)
  if (!controller) {
    controller = new JudgeSessionController()
    controllers.set(sessionId, controller)
  }
  return controller
}

/**
 * App-exit path: cancel every active Judge run. Each cancel aborts the in-flight
 * model requests, releases parked approval gates and lets the orchestrator run
 * its cleanup path. Sessions without an active run are untouched.
 */
export function cancelAllJudgeSessions(): number {
  let cancelled = 0
  for (const controller of controllers.values()) {
    if (controller.cancel()) {
      cancelled++
    }
  }
  return cancelled
}

export function _resetJudgeControllersForTests(): void {
  controllers.clear()
}
