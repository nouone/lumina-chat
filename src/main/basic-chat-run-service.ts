import { randomUUID } from 'node:crypto'
import {
  type CompactedSize,
  type CompactionPressure,
  type CompactionRequest,
  CompactionService,
  compactionFailureError,
  isAutoCompactionEnabled,
  type CompactionSummaryPort,
  getRequestOverheadBeyond,
  type RequestOverheadTokens,
} from '@chatbox/core/application/context'
import {
  BasicChatApprovalDecisionSchema,
  BasicChatApprovalUiPayloadSchema,
  type BasicChatApprovalMcpBinding,
  type BasicChatApprovalPolicyContext,
  type BasicChatApprovalRequest,
  type BasicChatApprovalUiPayload,
} from '@shared/basic-chat-approvals'
import {
  type BasicChatJudgeAnswerOutcome,
  type BasicChatJudgeMirrorEvent,
  type BasicChatJudgeReview,
  type BasicChatJudgeStartOutcome,
  isTerminalJudgeReviewStatus,
} from '@shared/basic-chat-judge'
import {
  FALLBACK_CONTEXT_WINDOW_TOKENS,
  getCompactionBudget,
  OUTPUT_RESERVE_TOKENS,
} from '@chatbox/core/application/token-estimation/math'
import {
  createInitialState,
  MidRunCompactionController,
  processStreamChunk,
  hasPendingSessionGeneration,
  withSessionGenerationLock,
  type GenerationSteeringConsumer,
} from '@chatbox/core/generation'
import { validatedToolSchema } from '@chatbox/core/mcp/schema'
import type {
  BasicChatAuxiliaryCommand,
  BasicChatApprovalMirrorEvent,
  BasicChatAuxiliaryPurpose,
  BasicChatAuxiliaryResult,
  BasicChatCompactionMirrorEvent,
  BasicChatCompactionRun,
  BasicChatCompactionResult,
  BasicChatImagePaintResult,
  BasicChatInferenceMeter,
  BasicChatInferenceReservation,
  BasicChatQueueEntry,
  BasicChatQueueMigrationDroppedItem,
  BasicChatQueueMigrationResult,
  BasicChatQueuePausedReason,
  BasicChatQueueState,
  BasicChatRead,
  BasicChatRun,
  BasicChatRunMirrorEvent,
  BasicChatReplyStreamEvent,
  BasicChatRunToolCounts,
  BasicChatSelection,
  BasicChatSession,
  BasicChatStorage,
  BasicChatSendResult,
} from '@shared/basic-chat-runs'
import { MAX_QUEUED_BASIC_CHAT_REQUESTS } from '@shared/basic-chat-runs'
import type { InferenceScheduler } from '@shared/inference/local-scheduler'
import {
  isMcpToolName,
  MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS,
  MAIN_HOST_ATTACHMENT_RAG_TOOLS,
  MAIN_HOST_DOWNLOAD_TOOLS,
  MAIN_HOST_FILE_READ_TOOLS,
  MAIN_HOST_NETWORK_READ_TOOLS,
  MAIN_HOST_SKILL_READ_TOOLS,
  MAIN_HOST_SKILL_TOOLS,
  mainHostToolDefinitions,
  runCommandShell,
} from '@shared/main-host-tools'
import { getRegistryModelMeta } from '@shared/model-registry/enrich'
import type { ModelInterface } from '@shared/models/types'
import { subscriptionProviderId } from '@shared/oauth/chatgpt-subscription-shared'
import { wrapInSystemReminder } from '@shared/utils/system-reminder'
import { VOICE_MODE_INSTRUCTION } from '@shared/voice-mode'
import { summarizeConversation } from '@shared/prompts'
import { estimateTokens, type TokenModel } from '@shared/token-estimation/tokenizer'
import { resolveCommandApprovalMode } from '@shared/types/command-execution'
import { createMessage, type Message, type MessageContentParts, type SessionHeader, type SessionPromptContextSnapshot, type SessionSettings, type Settings } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import type { ModelMessage, ToolSet } from 'ai'
import { z } from 'zod'
import {
  approvalArgumentsDigest,
  approvalDeniedResult,
  approvalPolicyContext,
  approvalPolicyDrift,
  approvalTimeoutMs,
  approvalUiPayload,
  canonicalWorkingDirectory,
  findPausedToolPart,
  mcpToolApprovalPayload,
  resolveApprovalWorkingDirectory,
  type BasicChatApprovalOptions,
  type BasicChatToolExecutionInput,
} from './basic-chat-approval'
import { applyConversationPrompt } from '@shared/prompts/project-prompt'
import type { BasicChatPromptPreparation, BasicChatPromptPreparationInput } from './basic-chat-prompt-preparation'
import { UNCLASSIFIED_REMOTE_TOOL_DENY_REASON } from '@shared/tool-policy'
import { ptcOutcomeModelResult } from '@shared/ptc/contract'
import { browserNetworkOrigin } from '@shared/browser-origin'
import { BUILT_IN_BROWSER_TOOL_NAME } from '@shared/built-in-browser'
import { builtInBrowserSkillBody } from '@shared/tools/built-in-browser-skill'
import {
  type BrowserToolInput,
  browserToolInputSchema,
  describeTool as describeBrowserTool,
  jsonModelOutput as browserJsonModelOutput,
  originsFromUserText,
  readModelOutput as browserReadModelOutput,
  readPage as readBrowserPage,
  runScript as runBrowserScript,
  snapshotModelOutput as browserSnapshotModelOutput,
  snapshotPage as snapshotBrowserPage,
} from '@shared/tools/built-in-browser-toolset'
import { USER_CANCELED_ERROR } from '@shared/main-host-tools'
import { PTC_MAX_TIMEOUT_MS, PTC_TOOLS, type PtcBridgeRequest, type PtcExecOutcome } from '@shared/ptc/protocol'
import { ptcPausedInfoFor, type PtcInnerDispatchResult, type MainPtcRunResult } from './ptc/main-ptc-host'
import { evaluateMainHostToolAdmission } from './tool-policy'
import { registerBasicChatSteeringConsumer } from './basic-chat-steering'
import { languageNameMap } from '@chatbox/i18n'
import { decideAutoReview, selectReviewTarget } from '@shared/executor-judge/auto-review'
import { buildJudgeSystemPrompt } from '@shared/executor-judge/prompt'
import { runExecutorJudge } from '@shared/executor-judge/orchestrator'
import {
  buildRunLabel,
  resolveJudgeSelection,
  resolveSessionMaxCycles,
} from '@shared/executor-judge/selection'
import {
  executorJudgePartFromReview,
  judgeAnswerSchema,
  judgeReadSchema,
  judgeStartCommandSchema,
  resolveMainJudgeReasoning,
} from './basic-chat-judge'

const readId = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase())
const sessionIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id !== 'new' && id !== 'undefined')
const selectionSchema = z
  .object({
    provider: z.string().trim().min(1).max(256),
    modelId: z.string().trim().min(1).max(256),
  })
  .strict()
/** Supported image mime types for a main-host send (same set the HTTP API accepts). */
const imagePayloadSchema = z
  .object({
    data: z
      .string()
      .min(16)
      .max(10 * 1024 * 1024)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  })
  .strict()
  .refine((image) => decodedImageMatchesMime(image.data, image.mime), {
    message: 'Image data does not match a real image file.',
  })

function decodedImageMatchesMime(data: string, mime: string): boolean {
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length < 12) return false
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value)
  switch (mime) {
    case 'image/png':
      return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    case 'image/jpeg':
      return at(0, 0xff, 0xd8, 0xff)
    case 'image/webp':
      return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)
    case 'image/gif':
      return at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39 || bytes[4] === 0x61)
    default:
      return false
  }
}

/** Data-URL storage key for a carried image payload (renderer/phone read it as-is). */
function imageDataUrl(image: { data: string; mime: string }): string {
  return `data:${image.mime};base64,${image.data}`
}

/** Model image part for a stored data-URL image part (main-host runs store images inline). */
function dataUrlImagePart(
  storageKey: string | undefined
): { type: 'image'; image: string; mediaType: string } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(storageKey ?? '')
  if (!match) return undefined
  return { type: 'image', image: match[2], mediaType: match[1] }
}

const commandSchema = z
  .object({
    sessionId: sessionIdSchema,
    commandId: readId,
    text: z.string().max(100_000),
    suppressDesktopAutoRead: z.boolean().optional(),
    voice: z.boolean().optional(),
    image: imagePayloadSchema.optional(),
  })
  .strict()
  .refine((command) => Boolean(command.text.trim()) || command.image !== undefined, {
    message: 'Message text is required',
  })
const steerCommandSchema = z
  .object({
    sessionId: sessionIdSchema,
    entryId: z.string().min(1).max(256),
  })
  .strict()
const queueEntryCommandSchema = steerCommandSchema
const updateQueuedCommandSchema = z
  .object({
    sessionId: sessionIdSchema,
    entryId: z.string().min(1).max(256),
    text: z
      .string()
      .max(100_000)
      .refine((text) => Boolean(text.trim())),
  })
  .strict()
const queueMigrationItemSchema = z.union([
  z
    .object({
      kind: z.literal('compaction'),
      id: z.string().min(1).max(256),
      createdAt: z.number(),
      prompt: z.string().max(10_000).optional(),
      force: z.boolean().optional(),
      conversationAnchorId: z.string().min(1).max(256).optional(),
      inFlight: z.boolean().optional(),
    })
    .passthrough(),
  z
    .object({
      // Entries written before the queue held more than one kind have no `kind`.
      kind: z.literal('message').optional(),
      id: z.string().min(1).max(256),
      createdAt: z.number(),
      message: z
        .object({
          id: z.string().optional(),
          contentParts: z.array(z.object({ type: z.string() }).passthrough()).default([]),
          files: z.array(z.unknown()).optional(),
          links: z.array(z.unknown()).optional(),
        })
        .passthrough(),
      conversationAnchorId: z.string().min(1).max(256).optional(),
      inFlight: z.boolean().optional(),
      steerRequested: z.boolean().optional(),
    })
    .passthrough(),
])
const toolCallAdmissionSchema = z
  .object({
    sessionId: sessionIdSchema,
    runId: z.string().min(1).max(256),
    replyMessageId: z.string().min(1).max(256),
    toolCallId: z.string().min(1).max(256),
    toolName: z.string().min(1).max(256),
    args: z.record(z.string(), z.unknown()),
    stepIndex: z.number().int().min(0).optional(),
    workingDirectory: z.string().max(4096).optional(),
    unattended: z.boolean().optional(),
    tainted: z.boolean().optional(),
    uiPayload: BasicChatApprovalUiPayloadSchema.optional(),
  })
  .strict()
const approvalAnswerSchema = z
  .object({
    sessionId: sessionIdSchema,
    requestId: z.string().min(1).max(256),
    decision: BasicChatApprovalDecisionSchema,
    clientId: z.string().trim().min(1).max(256),
  })
  .strict()
const approvalReadSchema = z.object({ sessionId: sessionIdSchema }).strict()
const queueMigrationCommandSchema = z.object({
  sessionId: sessionIdSchema,
  items: z.array(queueMigrationItemSchema).max(200),
})
const compactionCommandSchema = z
  .object({
    sessionId: sessionIdSchema,
    commandId: readId.optional(),
    kind: z.enum(['automatic', 'manual', 'generation']),
    prompt: z.string().max(10_000).optional(),
    force: z.boolean().optional(),
    deferIfBusy: z.boolean().optional(),
    pendingText: z.string().max(100_000).optional(),
    targetMessageId: readId.optional(),
    retainedToolCallId: z.string().trim().min(1).max(256).optional(),
    conversationAnchorId: readId.optional(),
  })
  .strict()
const auxiliaryCommandSchema = z
  .object({
    operationId: readId.optional(),
    purpose: z.enum(['autoTitle', 'summary', 'commandAssessment', 'ocr']),
    sessionId: sessionIdSchema.optional(),
    selection: selectionSchema.optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user', 'assistant']),
          content: z.union([
            z.string().max(100_000),
            z
              .array(
                z.union([
                  z.object({ type: z.literal('text'), text: z.string().max(100_000) }).strict(),
                  z.object({ type: z.literal('image'), image: z.string().max(10_000_000) }).strict(),
                ])
              )
              .min(1)
              .max(8),
          ]),
        })
      )
      .min(1)
      .max(64),
    tools: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(128),
          description: z.string().max(2000).optional(),
          inputSchema: z.record(z.string(), z.unknown()),
        })
      )
      .max(8)
      .optional(),
    maxSteps: z.number().int().min(1).max(4).optional(),
  })
  .strict()

// Queue delivery backoff and the cap after which a session's queue parks rather
// than dropping a message the user already committed.
const RETRY_DELAY_MS = 1_000
const MAX_RETRY_DELAY_MS = 30_000
const MAX_QUEUED_DELIVERY_ATTEMPTS = 10
// Upper bound on provider steps in one main-host work-mode tool turn.
const MAIN_HOST_MAX_TOOL_STEPS = 500

// A model step that sends nothing for this long is treated as stalled.
const STEP_FIRST_CHUNK_TIMEOUT_MS = 90_000
// How often a generating reply is saved (and re-sent to the window) mid-step.
const CHECKPOINT_INTERVAL_MS = 2_000
/** How often the in-progress reply is pushed to the window (display only). */
const REPLY_STREAM_INTERVAL_MS = 150
/**
 * Thinking-only frames are pushed at this cadence. Reasoning renders as plain
 * pre-wrapped text (no markdown parse), so the frame is cheap and does not need
 * the answer-text throttle; this keeps the reasoning trail at the pre-main-host
 * streaming speed.
 */
const THINKING_STREAM_INTERVAL_MS = 50

/** Total characters of answer text (reasoning parts excluded) in a part list. */
function answerTextChars(parts: MessageContentParts): number {
  let chars = 0
  for (const part of parts) if (part.type === 'text') chars += part.text.length
  return chars
}

/**
 * Frame cadence for the next push: the fast thinking cadence while the step is
 * only reasoning, the base cadence once answer text has grown (the window
 * re-parses the answer text; `from` still makes each frame carry only the new tail).
 */
export function replyStreamIntervalMs(answerTextGrew: boolean): number {
  return answerTextGrew ? REPLY_STREAM_INTERVAL_MS : THINKING_STREAM_INTERVAL_MS
}

function createReplyStream(
  send: ((event: BasicChatReplyStreamEvent) => void) | undefined,
  sessionId: string,
  messageId: string,
  from: number,
  read: () => { parts: MessageContentParts; status: Message['status'] }
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0
  // Seeded from the step's starting parts so a continued step's first frame is
  // judged on its own growth, not on text carried over from an earlier step.
  let lastTextChars = answerTextChars(read().parts)
  let nextDelay = replyStreamIntervalMs(false)
  const emit = () => {
    timer = undefined
    last = Date.now()
    const { parts, status } = read()
    send?.({ sessionId, messageId, from, parts: parts.slice(from), status })
    const textChars = answerTextChars(parts)
    nextDelay = replyStreamIntervalMs(textChars > lastTextChars)
    lastTextChars = textChars
  }
  return {
    push() {
      if (!send || timer) return
      timer = setTimeout(emit, Math.max(0, nextDelay - (Date.now() - last)))
    },
    close() {
      if (timer) clearTimeout(timer)
      timer = undefined
      send?.({ sessionId, messageId, done: true })
    },
  }
}
const STEP_IDLE_TIMEOUT_MS = 60_000
// Consecutive steps that produced only failed/unparsed tool calls before giving up.
const MAX_TOOL_RECOVERY_STEPS = 3

/** A run failure whose text is shown to the user on the reply instead of the generic category. */
class RunSurfaceError extends Error {}

class StepIdleTimeout extends Error {}

let stepTrace: (line: string, data: Record<string, unknown>) => void = () => {}
/** Wires the per-step trace (one log line per model step / loop exit). */
export function setBasicChatStepTrace(trace: (line: string, data: Record<string, unknown>) => void): void {
  stepTrace = trace
}
function traceStep(line: string, data: Record<string, unknown>): void {
  try {
    stepTrace(line, data)
  } catch {
    // Tracing must never affect a run.
  }
}

/**
 * Yields the stream's chunks but fails with StepIdleTimeout when no chunk arrives in time,
 * aborting the step's request so the provider connection is released.
 */
export async function* watchStepStream<T>(stream: AsyncIterable<T>, controller: AbortController): AsyncGenerator<T> {
  const iterator = stream[Symbol.asyncIterator]()
  let first = true
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new StepIdleTimeout(first ? 'no first chunk' : 'stream went idle')),
        first ? STEP_FIRST_CHUNK_TIMEOUT_MS : STEP_IDLE_TIMEOUT_MS
      )
    })
    let next: IteratorResult<T>
    try {
      next = await Promise.race([iterator.next(), timeout])
    } catch (error) {
      if (error instanceof StepIdleTimeout) {
        controller.abort(error)
        void iterator.return?.()?.catch(() => {})
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
    if (next.done) return
    first = false
    yield next.value
  }
}

const auxiliaryPriority: Record<BasicChatAuxiliaryPurpose, 'interactive' | 'scheduled'> = {
  autoTitle: 'interactive',
  summary: 'scheduled',
  commandAssessment: 'interactive',
  ocr: 'interactive',
}

const imagePaintCommandSchema = z
  .object({
    operationId: readId.optional(),
    selection: selectionSchema,
    prompt: z
      .string()
      .max(10_000)
      .refine((prompt) => Boolean(prompt.trim())),
    referenceImages: z.array(z.string().max(10_000_000)).max(8).optional(),
    num: z.number().int().min(1).max(8),
    aspectRatio: z.string().max(32).optional(),
  })
  .strict()

function runCommandShellForPlatform() {
  return runCommandShell(process.platform)
}

function toToolJsonValue(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null))
  } catch {
    return null
  }
}

function mcpResultSucceeded(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const record = result as { isError?: unknown; error?: unknown }
  return record.isError !== true && record.error === undefined
}

function toolResultOutput(part: { state?: unknown; result?: unknown }) {
  if (part.state === 'error') {
    const record = part.result as { error?: unknown; stderr?: unknown } | undefined
    const text =
      typeof record?.error === 'string'
        ? record.error
        : typeof record?.stderr === 'string'
          ? record.stderr
          : JSON.stringify(toToolJsonValue(part.result))
    return { type: 'error-text' as const, value: text }
  }
  return { type: 'json' as const, value: toToolJsonValue(part.result) }
}

function toolCallInput(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) ? toToolJsonValue(value) : {}
}

function buildAuxiliaryTools(tools: NonNullable<BasicChatAuxiliaryCommand['tools']>): ToolSet {
  const toolset: ToolSet = {}
  for (const tool of tools) {
    toolset[tool.name] = {
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: validatedToolSchema(tool.inputSchema),
    }
  }
  return toolset
}

interface BasicChatProvider {
  model: Pick<ModelInterface, 'chatStream' | 'paint'> & { isSupportVision?: () => boolean }
  concurrency: number
}

export type BasicChatToolCallResult =
  | { status: 'allowed' }
  | { status: 'denied'; reason: string; result?: unknown }
  | { status: 'pending'; request: BasicChatApprovalRequest }
  | { status: 'conflict'; request: BasicChatApprovalRequest }

export type BasicChatApprovalAnswerResult =
  | { status: 'approved'; request: BasicChatApprovalRequest; result?: unknown; error?: string }
  | { status: 'denied'; request: BasicChatApprovalRequest; reason?: string }
  | { status: 'expired'; request: BasicChatApprovalRequest }
  | { status: 'conflict'; request: BasicChatApprovalRequest }

/** Context frozen for the lifetime of one main-host run_program execution. */
interface PtcCallContext {
  sessionId: string
  runId: string
  replyMessageId: string
  /** The outer run_program tool part the nested requests project onto. */
  toolCallId: string
  stepIndex?: number
  replyArgs: Record<string, unknown>
  settings: SessionSettings
  tainted: boolean
  unattended: boolean
  /** Mirrors the direct read taint path: marks the in-memory run tainted. */
  onTaint: () => void
  /** The run's abort signal, forwarded to every inner tool execution. */
  signal?: AbortSignal
}

interface ActiveJudgeReviewControl {
  sessionId: string
  reviewId: string
  controller: AbortController
  steeringNotes: string[]
  paused: boolean
  pausedResolvers: Array<() => void>
  gateResolvers: Array<(decision: 'continue' | 'stop') => void>
  executionIds: Set<string>
  correctionActive?: boolean
}

export class BasicChatRunService {
  private readonly active = new Map<string, AbortController>()
  /** Session of each active run controller, so a chat-id cancellation can find its run. */
  private readonly activeRunSessions = new Map<string, string>()

  constructor(
    private readonly store: BasicChatStorage,
    private readonly scheduler: InferenceScheduler,
    private readonly resolveProvider: (selection: BasicChatSelection) => Promise<BasicChatProvider>,
    private readonly reportError: (error: unknown) => void,
    private readonly resolveAuxiliarySelection: (
      purpose: BasicChatAuxiliaryPurpose
    ) => BasicChatSelection | undefined = () => undefined,
    /**
     * Main prompt dependency at the generation preparation seam. When absent the
     * run keeps the plain text prompt composition; when present it resolves the
     * frozen prompt-context snapshot and the instruction section for the turn.
     */
    private readonly preparePrompt?: (
      input: BasicChatPromptPreparationInput
    ) => Promise<BasicChatPromptPreparation>,
    /** Committed global settings for compaction policy and summary defaults. */
    private readonly readGlobalSettings?: () => Settings,
    /** Summary model selection; defaults to the session's own selection. */
    private readonly resolveSummarySelection?: (sessionSettings: SessionSettings) => BasicChatSelection,
    /** Run-ledger-shaped reservation for summary inference charges. */
    private readonly reservation?: BasicChatInferenceReservation,
    /**
     * Mirrors this run's admission and terminal state to the renderer's
     * RunLedger so the tool-admission gate recognises host-driven turns as
     * tracked runs. Absent in tests and headless hosts.
     */
    private readonly mirrorRun?: (event: BasicChatRunMirrorEvent) => void,
    private readonly mirrorCompaction?: (event: BasicChatCompactionMirrorEvent) => void,
    /** Main-side admission/safety/clock and the tool executor seam. */
    private readonly approvals?: BasicChatApprovalOptions,
    /** Pushes created and resolved approval requests to the renderer. */
    private readonly mirrorApproval?: (event: BasicChatApprovalMirrorEvent) => void,
    /** Pushes created and updated Judge review records to the renderer. */
    private readonly mirrorJudge?: (event: BasicChatJudgeMirrorEvent) => void
  ) {
    void this.mirrorJudge
  }

  private readonly judgeControls = new Map<string, ActiveJudgeReviewControl>()
  /** Per-run tool admission counts for run history, sent with status changes. */
  private readonly toolCounts = new Map<string, BasicChatRunToolCounts>()
  private readonly judgeActiveBySession = new Map<string, string>()
  private judgeRunCounter = 0

  private emitApproval(request: BasicChatApprovalRequest | undefined): void {
    if (request) this.mirrorApproval?.({ sessionId: request.sessionId, request })
  }

  private approvalNow(): number {
    return this.approvals?.now?.() ?? Date.now()
  }

  private compaction?: CompactionService
  private readonly restoredBaselines = new Set<string>()
  /** Live bridged-operation progress of in-flight main-host run_program calls. */
  private readonly ptcProgress = new Map<string, { operations: number; lastTool: string; startedAt: number }>()
  // In-process wakeups for a durable steer request. The durable flag on the
  // queue entry remains the source of truth; this only tells the running
  // generation to check at its next safe chunk boundary. A restart has no
  // running generation, so the entry simply delivers in order.
  private readonly steerSignals = new Set<string>()
  /** Sessions whose running reply is compacting mid-run, with the provider whose slot the reply holds. */
  private readonly midRunCompactionProviders = new Map<string, string>()

  private emitJudge(review: BasicChatJudgeReview | undefined): void {
    if (review) this.mirrorJudge?.({ sessionId: review.sessionId, review })
  }

  /** Writes the read-only part projection of a durable review record. */
  private async projectJudgeReview(review: BasicChatJudgeReview): Promise<void> {
    const part = executorJudgePartFromReview(review)
    await this.updateReplyMessage(review.sessionId, review.replyMessageId, (current) => {
      const parts = [...current.contentParts]
      const index = parts.findIndex((item) => item.type === 'executor-judge' && item.runId === review.runId)
      if (index >= 0) {
        parts[index] = part
        return { ...current, contentParts: parts }
      }
      return { ...current, contentParts: [...parts, part] }
    })
    this.emitJudge(review)
  }

  private async transitionJudgeReview(
    sessionId: string,
    reviewId: string,
    update: (review: BasicChatJudgeReview) => BasicChatJudgeReview | undefined
  ): Promise<BasicChatJudgeReview | undefined> {
    const result = await this.store.updateJudgeReview?.(sessionId, reviewId, update)
    return result?.applied ? result.review : undefined
  }

  /** Restart: running/awaiting reviews are terminal and nothing is replayed. */
  async recoverJudgeReviews(): Promise<void> {
    if (!this.store.readJudgeSessionIds) return
    for (const sessionId of await this.store.readJudgeSessionIds()) {
      await withSessionGenerationLock(sessionId, async () => {
        const now = this.approvalNow()
        const reviews = (await this.store.readJudgeReviews?.(sessionId)) ?? []
        for (const review of reviews) {
          if (isTerminalJudgeReviewStatus(review.status)) continue
          const interrupted = await this.transitionJudgeReview(sessionId, review.reviewId, (current) =>
            isTerminalJudgeReviewStatus(current.status)
              ? undefined
              : { ...current, status: 'interrupted', paused: undefined, updatedAt: now, finishedAt: now, error: 'The app restarted during the review; nothing was replayed.' }
          )
          if (interrupted) {
            try {
              await this.projectJudgeReview(interrupted)
            } catch {
              // Projection of a deleted reply must not block recovery.
            }
          }
        }
      })
    }
  }

  async judgeRead(raw: unknown): Promise<BasicChatJudgeReview[]> {
    const { sessionId } = judgeReadSchema.parse(raw)
    return (await this.store.readJudgeReviews?.(sessionId)) ?? []
  }

  private judgeActive(sessionId: string): string | undefined {
    const reviewId = this.judgeActiveBySession.get(sessionId)
    if (!reviewId) return undefined
    return this.judgeControls.has(reviewId) ? reviewId : undefined
  }

  /**
   * Starts a main-host Judge review over an existing settled reply. The reply
   * is reviewed as a work product (review-first); corrections in supervised or
   * autonomous mode call the session's own model.
   */
  async judgeStart(raw: unknown): Promise<BasicChatJudgeStartOutcome> {
    const command = judgeStartCommandSchema.parse(raw)
    const { sessionId } = command
    return await withSessionGenerationLock(sessionId, async () => {
      const read = await this.readSession(sessionId)
      if (!read) throw new Error('Chat session does not exist')
      const reply = read.messages.find(
        (message) => message.id === command.replyMessageId && message.role === 'assistant'
      )
      if (!reply) return { status: 'conflict', reason: 'No assistant reply to review was found.' }
      const settings = read.settings ?? {}
      const activeId = this.judgeActive(sessionId)
      if (activeId) {
        const active = (await this.store.readJudgeReviews?.(sessionId))?.find((r) => r.reviewId === activeId)
        return { status: 'conflict', ...(active ? { review: active } : {}), reason: 'A review is already running for this session.' }
      }
      if (!this.store.createJudgeReview || !this.store.updateJudgeReview) {
        throw new Error('Judge review storage is unavailable')
      }
      const mode = command.mode ?? (settings.executorJudge?.mode === 'autonomous' ? 'autonomous' : settings.executorJudge?.mode === 'manual' ? 'manual' : 'supervised')
      const selection = resolveJudgeSelection(settings)
      if (!selection.provider || !selection.modelId) {
        return { status: 'conflict', reason: 'Judge model is not configured.' }
      }
      const maxCycles = mode === 'manual' && !command.issues?.length ? 1 : (command.maxCycles ?? resolveSessionMaxCycles(settings))
      const runId = buildRunLabel(++this.judgeRunCounter)
      const reviewId = randomUUID()
      const now = this.approvalNow()
      const review: BasicChatJudgeReview = {
        reviewId,
        sessionId,
        replyMessageId: reply.id,
        runId,
        mode,
        status: 'running',
        cycle: 1,
        maxCycles,
        selection: { provider: selection.provider, modelId: selection.modelId },
        createdAt: now,
        updatedAt: now,
      }
      const created = await this.store.createJudgeReview(sessionId, review)
      if (!created) return { status: 'conflict', reason: 'A review with this identity already exists.' }
      await this.projectJudgeReview(review)
      // Run detached: the command resolves once the durable record exists.
      void this.runJudgeReview(review, reply, this.taskTextForReply(read, reply), settings, command.issues ?? []).catch(
        (error: unknown) => this.reportError(error)
      )
      return { status: 'started', review }
    })
  }

  private taskTextForReply(read: BasicChatRead, reply: Message): string {
    const index = read.messages.findIndex((message) => message.id === reply.id)
    for (let i = index - 1; i >= 0; i -= 1) {
      if (read.messages[i].role === 'user') {
        const text = getMessageText(read.messages[i], true, false).trim()
        if (text) return text
      }
    }
    return 'Review the assistant reply.'
  }

  private async runJudgeReview(
    initial: BasicChatJudgeReview,
    reply: Message,
    taskText: string,
    settings: SessionSettings,
    seedIssues: string[]
  ): Promise<void> {
    void reply
    const { sessionId, reviewId, runId, mode } = initial
    const controller = new AbortController()
    const control: ActiveJudgeReviewControl = {
      sessionId,
      reviewId,
      controller,
      steeringNotes: [],
      paused: false,
      pausedResolvers: [],
      gateResolvers: [],
      executionIds: new Set(),
    }
    this.judgeControls.set(reviewId, control)
    this.judgeActiveBySession.set(sessionId, reviewId)
    const persist = async (patch: Partial<BasicChatJudgeReview>): Promise<void> => {
      const now = this.approvalNow()
      const updated = await this.transitionJudgeReview(sessionId, reviewId, (current) =>
        isTerminalJudgeReviewStatus(current.status)
          ? undefined
          : {
              ...current,
              ...patch,
              updatedAt: now,
              ...(patch.status && isTerminalJudgeReviewStatus(patch.status) ? { finishedAt: now } : {}),
            }
      )
      if (!updated) return
      await this.projectJudgeReview(updated)
    }
    let slot: ReturnType<InferenceScheduler['enqueue']> | undefined
    try {
      const selection = resolveJudgeSelection(settings)
      if (!selection.provider || !selection.modelId) throw new Error('Judge model is not configured.')
      const judgeProviderId = selection.provider
      const judgeModelId = selection.modelId
      const sessionProvider = settings.provider ? await this.resolveProvider({ provider: settings.provider, modelId: settings.modelId ?? '' }) : undefined
      const judgeProvider = await this.resolveProvider({ provider: selection.provider, modelId: selection.modelId })
      this.scheduler.registerProvider(selection.provider, { concurrency: judgeProvider.concurrency })
      const acquireJudgeSlot = async () => {
        controller.signal.throwIfAborted()
        const queued = this.scheduler.enqueue({ priority: 'judge', providerId: judgeProviderId, model: judgeModelId })
        slot = queued
        const cancel = () => queued.cancel()
        controller.signal.addEventListener('abort', cancel, { once: true })
        try {
          await queued.whenRunning()
          controller.signal.throwIfAborted()
        } finally {
          controller.signal.removeEventListener('abort', cancel)
        }
      }
      await acquireJudgeSlot()
      // Every correction is admitted as an ordinary turn, using the existing
      // workspace permissions, prompt preparation, scheduler and tool ledger.
      let correctionAnchor = reply.id
      const runCorrection = async (instruction: string) => {
        slot?.markTerminated()
        slot = undefined
        control.correctionActive = true
        try {
          const corrected = await withSessionGenerationLock(sessionId, async () => {
            controller.signal.throwIfAborted()
            const current = await this.store.read(sessionId)
            if (!current || current.messages.at(-1)?.id !== correctionAnchor ||
                current.messages.some((message) => message.generating) ||
                await this.hasPendingApproval(sessionId)) {
              throw new Error('Correction blocked: the conversation changed or another turn needs attention.')
            }
            if (settings.agentMode?.value === 'on' &&
                !(await this.mainHostToolsFor(current.settings, sessionId))) {
              throw new Error('Correction blocked: the managed Executor tools are unavailable.')
            }
            let admitted: BasicChatRun | undefined
            const cancel = () => {
              if (admitted) this.cancel(admitted.id)
            }
            controller.signal.addEventListener('abort', cancel, { once: true })
            try {
              const outcome = await this.admitSend(commandSchema.parse({
                sessionId, commandId: randomUUID(), text: instruction, suppressDesktopAutoRead: true,
              }), (run) => {
                admitted = run
                if (controller.signal.aborted) cancel()
              })
              controller.signal.throwIfAborted()
              if (outcome || !admitted) throw new Error('Correction was not admitted as a managed run.')
              const saved = (await this.store.read(sessionId))?.session.runs.find((run) => run.id === admitted?.id)
              if (saved?.status === 'waiting') {
                throw new Error('Correction is waiting for a normal tool approval. Resolve it in the chat before reviewing again.')
              }
              if (!saved || saved.status !== 'completed' || saved.reply.error) {
                throw new Error('Correction did not complete successfully.')
              }
              return saved.reply
            } finally {
              controller.signal.removeEventListener('abort', cancel)
            }
          })
          correctionAnchor = corrected.id
          await acquireJudgeSlot()
          return { text: getMessageText(corrected, true, false), usage: corrected.usage,
            timing: { wallMs: corrected.generationDuration } }
        } finally {
          control.correctionActive = false
        }
      }
      const reasoning = resolveMainJudgeReasoning(settings, this.readGlobalSettings?.(), selection.provider, selection.modelId)
      const judgeTools = this.approvals?.ptc
        ? (await import('./judge-tools')).buildMainJudgeToolset({
            sessionId,
            toolCallId: runId,
            roots: (settings.workingDirectories ?? []).filter((directory) => directory.trim().length > 0),
            safety: this.approvals.readSafetyLists(),
            host: this.approvals.ptc,
            onExecutionId: (id) => {
              if (id) control.executionIds.add(id)
            },
          })
        : undefined
      const languageCode = (this.readGlobalSettings?.()?.language ?? 'en') as keyof typeof languageNameMap
      const languageName = languageNameMap[languageCode] ?? 'English'
      const gate = mode === 'supervised'
        ? async (_cycle: number, issues: string[]): Promise<'continue' | 'stop'> => {
            // Do not occupy an inference slot while awaiting a human decision.
            slot?.markTerminated()
            slot = undefined
            const decisionPromise = new Promise<'continue' | 'stop'>((resolve) => control.gateResolvers.push(resolve))
            await persist({ status: 'awaiting_approval', issues })
            const waitForResume = async () => {
              while (control.paused && !controller.signal.aborted) {
                await new Promise<void>((resolve) => control.pausedResolvers.push(resolve))
              }
            }
            await waitForResume()
            if (controller.signal.aborted) return 'stop'
            const decision = await decisionPromise
            await waitForResume()
            if (controller.signal.aborted) return 'stop'
            await persist({ status: 'running' })
            return decision
          }
        : undefined
      const record = await runExecutorJudge({
        task: {
          id: `${runId}-task`,
          role: 'user',
          timestamp: this.approvalNow(),
          contentParts: [{ type: 'text', text: taskText }],
        },
        ports: {
          executor: sessionProvider?.model as unknown as ModelInterface,
          runCorrection,
          judge: judgeProvider.model as unknown as ModelInterface,
          ...(judgeTools ? { judgeTools } : {}),
          ...(reasoning.providerOptions ? { judgeProviderOptions: reasoning.providerOptions } : {}),
          systemPrompt: { executor: '', judge: buildJudgeSystemPrompt(languageName) },
          maxCycles: initial.maxCycles,
          signal: controller.signal,
          conversationLabel: runId,
          seedExecutorOutput: getMessageText(reply, true, false),
          ...(seedIssues.length ? { seedIssues } : {}),
          ...(gate ? { gateBeforeCorrection: gate } : {}),
          takeSteeringNotes: () => {
            const notes = control.steeringNotes
            control.steeringNotes = []
            return notes
          },
          convertMessages: async (messages, options) => {
            const { convertToModelMessages } = await import('@shared/services/model-message-converter')
            return await convertToModelMessages(messages, async () => null, options)
          },
        },
      })
      const lastCycle = record.cycles.at(-1)
      const verdict = lastCycle?.verdict
      await persist({
        status: record.status === 'judge_unavailable' ? 'judge_error' : record.status,
        cycle: record.cycles.length || 1,
        ...(verdict?.status === 'needs_correction' ? { issues: verdict.issues } : {}),
        ...(verdict && (verdict.status === 'pass' || verdict.status === 'unverified')
          ? { summary: verdict.summary }
          : {}),
        ...(verdict?.evidence?.length ? { evidence: verdict.evidence } : {}),
        ...(verdict?.notes?.length ? { notes: verdict.notes } : {}),
        ...(record.error ? { error: record.error } : {}),
        judgeModel: selection.modelId,
        ...(reasoning.level ? { judgeReasoningEffort: reasoning.level } : {}),
        executorUsage: record.executorUsage as Record<string, unknown>,
        judgeUsage: record.judgeUsage as Record<string, unknown>,
        ...(record.executorTiming ? { executorTiming: record.executorTiming as Record<string, unknown> } : {}),
        ...(record.judgeTiming ? { judgeTiming: record.judgeTiming as Record<string, unknown> } : {}),
      })
    } catch (error) {
      const aborted = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
      await persist(
        aborted
          ? { status: 'cancelled', error: 'The review was cancelled.' }
          : { status: 'judge_error', error: error instanceof Error ? error.message : String(error) }
      ).catch(() => {})
    } finally {
      slot?.markTerminated()
      for (const executionId of control.executionIds) this.approvals?.ptc?.cancel(executionId)
      if (this.judgeControls.get(reviewId) === control) this.judgeControls.delete(reviewId)
      if (this.judgeActiveBySession.get(sessionId) === reviewId) this.judgeActiveBySession.delete(sessionId)
    }
  }

  /** Judge review command: approve/reject the gate, pause/resume, cancel, steer. */
  async judgeAnswer(raw: unknown): Promise<BasicChatJudgeAnswerOutcome> {
    const command = judgeAnswerSchema.parse(raw)
    const { sessionId, reviewId, action } = command
    const answer = async (): Promise<BasicChatJudgeAnswerOutcome> => {
      const review = (await this.store.readJudgeReviews?.(sessionId))?.find((r) => r.reviewId === reviewId)
      if (!review) return { status: 'not-found' }
      const control = this.judgeControls.get(reviewId)
      if (isTerminalJudgeReviewStatus(review.status)) {
        return { status: 'conflict', review, reason: 'The review is already finished.' }
      }
      if (!control) return { status: 'conflict', review, reason: 'The review is no longer active.' }
      switch (action) {
        case 'approve':
        case 'reject': {
          if (review.status !== 'awaiting_approval') {
            return { status: 'conflict', review, reason: 'No review is waiting for approval.' }
          }
          const resolver = control.gateResolvers.shift()
          const decided = await this.transitionJudgeReview(sessionId, reviewId, (current) =>
            current.status === 'awaiting_approval' ? { ...current, updatedAt: this.approvalNow() } : undefined
          )
          if (!resolver || !decided) return { status: 'conflict', review, reason: 'No review is waiting for approval.' }
          resolver(action === 'approve' ? 'continue' : 'stop')
          return { status: 'ok', review: decided }
        }
        case 'pause': {
          if (control.paused) return { status: 'conflict', review, reason: 'The review is already paused.' }
          control.paused = true
          const paused = await this.transitionJudgeReview(sessionId, reviewId, (current) =>
            isTerminalJudgeReviewStatus(current.status) ? undefined : { ...current, paused: true, updatedAt: this.approvalNow() }
          )
          if (!paused) return { status: 'conflict', review }
          await this.projectJudgeReview(paused)
          return { status: 'ok', review: paused }
        }
        case 'resume': {
          if (!control.paused) return { status: 'conflict', review, reason: 'The review is not paused.' }
          control.paused = false
          const waiters = control.pausedResolvers
          control.pausedResolvers = []
          for (const resolve of waiters) resolve()
          const resumed = await this.transitionJudgeReview(sessionId, reviewId, (current) =>
            isTerminalJudgeReviewStatus(current.status) ? undefined : { ...current, paused: undefined, updatedAt: this.approvalNow() }
          )
          if (!resumed) return { status: 'conflict', review }
          await this.projectJudgeReview(resumed)
          return { status: 'ok', review: resumed }
        }
        case 'cancel': {
          const cancelled = await this.transitionJudgeReview(sessionId, reviewId, (current) =>
            isTerminalJudgeReviewStatus(current.status)
              ? undefined
              : { ...current, status: 'cancelled', paused: undefined, updatedAt: this.approvalNow(), finishedAt: this.approvalNow(), error: 'The review was cancelled.' }
          )
          if (!cancelled) return { status: 'conflict', review }
          control.controller.abort()
          for (const resolve of control.gateResolvers) resolve('stop')
          control.gateResolvers = []
          if (control.paused) {
            control.paused = false
            for (const resolve of control.pausedResolvers) resolve()
            control.pausedResolvers = []
          }
          for (const executionId of control.executionIds) this.approvals?.ptc?.cancel(executionId)
          await this.projectJudgeReview(cancelled)
          return { status: 'ok', review: cancelled }
        }
        case 'steer': {
          const note = (command.note ?? '').trim()
          if (!note) return { status: 'conflict', review, reason: 'A steering note is required while a review is running.' }
          control.steeringNotes.push(note)
          return { status: 'ok', review }
        }
        default:
          return { status: 'conflict', review, reason: 'Unknown review action.' }
      }
    }
    // The managed correction owns the generation lock; cancellation must be
    // able to signal it without waiting for the turn to finish.
    const active = this.judgeControls.get(reviewId)
    if (action === 'cancel' && active?.sessionId === sessionId && active.correctionActive) return await answer()
    return await withSessionGenerationLock(sessionId, answer)
  }

  /** Main-host auto-review admission evaluated from durable state; no model judgment. */
  private async maybeAutoReviewAfterTurn(sessionId: string, settings: SessionSettings): Promise<void> {
    try {
      if (!this.store.createJudgeReview || !this.store.updateJudgeReview) return
      if (settings.executorJudge?.enabled !== true) return
      if (settings.executorJudge.mode === 'manual') return
      if (this.judgeActive(sessionId)) return
      const read = await this.readSession(sessionId)
      if (!read) return
      const window = read.messages.slice(-20)
      const target = selectReviewTarget(window)
      const reviews = (await this.store.readJudgeReviews?.(sessionId)) ?? []
      const generating = read.messages.some((message) => message.generating === true)
      const queued = (await this.store.readQueuedRequests(sessionId).catch(() => [])).length > 0
      const decision = decideAutoReview({
        sessionType: 'chat',
        reply: target?.reply ?? null,
        ...(target?.prompt ? { prompt: target.prompt } : {}),
        judge: settings.executorJudge,
        controllerRunning: false,
        generating,
        queued,
        alreadyReviewed: target ? reviews.some((review) => review.replyMessageId === target.reply.id) : false,
      })
      if (!decision.triggered || !target) return
      const outcome = await this.judgeStart({
        sessionId,
        replyMessageId: target.reply.id,
        mode: settings.executorJudge.mode === 'autonomous' ? 'autonomous' : 'supervised',
      })
      void outcome
    } catch {
      // Auto-review admission is best-effort and never affects the turn.
    }
  }

  async create(raw: unknown): Promise<BasicChatSession> {
    const input = selectionSchema
      .extend({ copilotId: z.string().trim().min(1).max(256).optional() })
      .parse(raw)
    const { copilotId, ...selection } = input
    const session: BasicChatSession = {
      id: randomUUID(),
      selection,
      ...(copilotId ? { copilotId } : {}),
      runs: [],
    }
    await this.store.create(session)
    return session
  }

  async read(raw: unknown): Promise<BasicChatSession | undefined> {
    return (await this.readSession(sessionIdSchema.parse(raw)))?.session
  }

  hasActiveRuns(): boolean {
    return this.active.size > 0
  }

  /**
   * A restart loses the in-memory drain state, so the durable queue is re-driven
   * here: every session that still holds accepted-while-busy requests drains
   * again, and an item whose admission already landed resumes idempotently.
   */
  async recoverQueuedWork(): Promise<void> {
    await this.recoverApprovals()
    await this.recoverJudgeReviews()
    // Interrupted main-host loop calls left in the live `call` state have an
    // unknown outcome after a crash; project them without re-running anything.
    for (const sessionId of (await this.store.readSessionIds?.()) ?? []) {
      await withSessionGenerationLock(sessionId, async () => {
        const interrupted = await this.readSession(sessionId)
        if (interrupted) await this.reconcileInterruptedMainHostTools(sessionId, interrupted)
      })
    }
    for (const sessionId of await this.store.readQueuedSessionIds()) {
      // A session whose localStorage queue is being migrated must not start
      // draining until that migration has fully written; the migration reschedules
      // the drain once its batch write settles.
      const migration = this.queueMigrations.get(sessionId)
      if (migration) await migration
      this.scheduleDrain(sessionId)
    }
  }

  /**
   * One-time cutover of a session's renderer-persisted queue into the main-host
   * durable queue. The renderer has already stopped its own drain for this
   * session before invoking; nothing here schedules delivery until the batch
   * write is durable, so the two drain loops can never race on the same queue.
   */
  async migrateQueue(raw: unknown): Promise<BasicChatQueueMigrationResult> {
    const command = queueMigrationCommandSchema.parse(raw)
    const { sessionId } = command
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    this.queueMigrations.set(sessionId, barrier)
    const entries: BasicChatQueueEntry[] = []
    const migrated: string[] = []
    const dropped: BasicChatQueueMigrationDroppedItem[] = []
    try {
      for (const item of command.items) {
        if (item.kind === 'compaction') {
          entries.push({
            kind: 'compaction',
            id: item.id,
            createdAt: item.createdAt,
            ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
            ...(item.force === true ? { force: true } : {}),
            ...(item.conversationAnchorId ? { conversationAnchorId: item.conversationAnchorId } : {}),
          })
          migrated.push(item.id)
          continue
        }
        // The main-host send command is text-only. A part the command cannot
        // carry (an image, a tool call, reasoning, ...) drops just this item; the
        // user re-typing it is strictly better than blocking the cutover.
        const unsupported = item.message.contentParts.find((part) => part.type !== 'text' && part.type !== 'info')
        if (unsupported) {
          dropped.push({ id: item.id, reason: `unsupported content part type: ${unsupported.type}` })
          continue
        }
        if ((item.message.files?.length ?? 0) > 0 || (item.message.links?.length ?? 0) > 0) {
          dropped.push({ id: item.id, reason: 'message carries file or link attachments' })
          continue
        }
        // Reuse the shared extraction path the send/prompt code already uses.
        const text = getMessageText(item.message as unknown as Message, false)
        if (!text.trim()) {
          dropped.push({ id: item.id, reason: 'message has no text content' })
          continue
        }
        entries.push({
          kind: 'message',
          id: item.id,
          createdAt: item.createdAt,
          text,
          // The queued message id is a UUID and the main-host queue already keys
          // entries by commandId; admission dedups only against run.commandId,
          // which cannot equal this never-admitted id. inFlight/steerRequested
          // are dropped: they referred to a generation that no longer exists.
          commandId: item.id,
          ...(item.conversationAnchorId ? { conversationAnchorId: item.conversationAnchorId } : {}),
        })
        migrated.push(item.id)
      }
      if (entries.length > 0) {
        if (this.store.queueRequests) await this.store.queueRequests(sessionId, entries)
        else for (const entry of entries) await this.store.queueRequest(sessionId, entry)
      }
      return { sessionId, migrated, dropped }
    } finally {
      if (this.queueMigrations.get(sessionId) === barrier) this.queueMigrations.delete(sessionId)
      release()
      // The batch write settled (or failed without writing anything): recovery
      // and enqueue may now drain this session.
      this.scheduleDrain(sessionId)
    }
  }

  /**
   * Main-side tool-call admission for one attempt. Creates a durable pending
   * request and a paused projection without holding a promise or permit, denies
   * refused calls (including unattended unverifiable tools) without creating a
   * request, and reports policy-allowed calls for the caller to execute.
   */
  async requestToolCall(raw: unknown): Promise<BasicChatToolCallResult> {
    const command = toolCallAdmissionSchema.parse(raw)
    return await this.admitToolCall(command)
  }

  private async admitToolCall(
    command: z.infer<typeof toolCallAdmissionSchema>,
    options: { active?: boolean } = {}
  ): Promise<BasicChatToolCallResult> {
    if (!this.approvals) throw new Error('Main tool admission is not configured')
    const safety = this.approvals.readSafetyLists()
    const read = await this.readSession(command.sessionId)
    if (!read) throw new Error('Chat session does not exist')
    const run = read.session.runs.find((candidate) => candidate.id === command.runId)
    if (!run) throw new Error('Chat run does not exist')
    if (run.reply.id !== command.replyMessageId) throw new Error('Chat reply does not match the run')
    if (run.status !== 'running' && run.status !== 'waiting') throw new Error('Chat run is not active')
    const settings = read.settings ?? {}
    const workingDirectory = resolveApprovalWorkingDirectory(command, settings)
    const policy = approvalPolicyContext(settings, safety, command.tainted ?? false)
    const mcpCall = isMcpToolName(command.toolName)
    const mcpInfo = mcpCall ? this.approvals.mcp?.describeTool(command.toolName) : undefined
    let payload: BasicChatApprovalUiPayload | undefined
    if (mcpCall && mcpInfo) payload = mcpToolApprovalPayload(mcpInfo, command.args)
    const uiPayload = (): BasicChatApprovalUiPayload => {
      if (payload) return payload
      if (command.uiPayload) {
        payload = command.uiPayload
        return payload
      }
      try {
        payload = approvalUiPayload(command.toolName, command.args, workingDirectory, {
          sessionId: command.sessionId,
          shell: runCommandShellForPlatform(),
          ...(this.approvals?.resolveCommandRetry ? { resolveCommandRetry: this.approvals.resolveCommandRetry } : {}),
        })
        return payload
      } catch {
        payload = {
          type: 'user_exec_approval',
          command: typeof command.args.command === 'string' ? command.args.command : '',
          workdir: workingDirectory,
        }
        return payload
      }
    }
    const decision = evaluateMainHostToolAdmission({
      toolName: command.toolName,
      args: command.args,
      safety,
      approvalMode: policy.approvalMode,
      tainted: command.tainted ?? false,
      unattended: command.unattended ?? false,
      approved: false,
    })
    const refuse = async (result: unknown, state: 'error' | 'result' = 'error'): Promise<void> => {
      if (options.active) {
        await this.recordToolCallOutcome(command.sessionId, command.replyMessageId, {
          toolCallId: command.toolCallId,
          toolName: command.toolName,
          args: command.args,
          result,
          state,
        })
        return
      }
      await this.projectResolvedToolCall(command.sessionId, command.replyMessageId, {
        toolCallId: command.toolCallId,
        toolName: command.toolName,
        args: command.args,
        result,
        state,
      })
    }
    let needsApproval = decision.outcome === 'approval-required'
    if (decision.outcome === 'denied') {
      const reason = decision.reason ?? 'The call was denied by policy.'
      const unreviewedRemote = mcpCall && reason === UNCLASSIFIED_REMOTE_TOOL_DENY_REASON
      if (unreviewedRemote && !command.unattended && mcpInfo?.running) {
        // An interactive run reviews an unclassified remote call as a persisted request;
        // the shared remote-tool rule still denies every automatic path.
        needsApproval = true
      } else if (unreviewedRemote && !command.unattended) {
        const unavailable = 'MCP server is not running.'
        const result = { isError: true, error: unavailable }
        await refuse(result)
        return { status: 'denied', reason: unavailable, result }
      } else {
        const result = payload ? approvalDeniedResult(payload, reason) : mcpCall ? { isError: true, error: `MCP tool denied: ${reason}` } : approvalDeniedResult(uiPayload(), reason)
        await refuse(result)
        return { status: 'denied', reason, result }
      }
    }
    if (mcpCall && !needsApproval) {
      if (command.unattended) {
        const reason = UNCLASSIFIED_REMOTE_TOOL_DENY_REASON
        const result = payload ? approvalDeniedResult(payload, reason) : { isError: true, error: `MCP tool denied: ${reason}` }
        await refuse(result)
        return { status: 'denied', reason, result }
      }
      needsApproval = true
    }
    if (mcpCall && needsApproval && (!mcpInfo || !mcpInfo.running)) {
      const reason = 'MCP server is not running.'
      const result = { isError: true, error: reason }
      await refuse(result)
      return { status: 'denied', reason, result }
    }
    let explicitPayload: BasicChatApprovalUiPayload | undefined
    if (
      !needsApproval &&
      !mcpCall &&
      (command.toolName === 'write_file' || command.toolName === 'edit_file') &&
      this.approvals.fileMutationAdmission
    ) {
      const fileDecision = await this.approvals.fileMutationAdmission({
        sessionId: command.sessionId,
        toolName: command.toolName,
        args: command.args,
        workingDirectory,
        workingDirectories: (settings.workingDirectories ?? []).filter((directory) => directory.trim().length > 0),
        approvalMode: policy.approvalMode,
      })
      if (fileDecision.status === 'error') {
        const resultRecord = fileDecision.result as { error?: unknown } | undefined
        const reason = typeof resultRecord?.error === 'string' ? resultRecord.error : 'The file mutation could not be previewed.'
        await refuse(fileDecision.result)
        return { status: 'denied', reason, result: fileDecision.result }
      }
      if (fileDecision.status === 'approval-required') {
        needsApproval = true
        explicitPayload = fileDecision.payload
      }
    }
    if (!needsApproval) return { status: 'allowed' }
    if (command.unattended) {
      const reason = 'Approvals are unavailable to unattended runs.'
      const result = approvalDeniedResult(explicitPayload ?? uiPayload(), reason)
      await refuse(result)
      return { status: 'denied', reason, result }
    }
    if (explicitPayload) payload = explicitPayload
    const existing = (
      await this.store.readApprovalRequests?.(command.sessionId)
    )?.find(
      (request) =>
        request.replyMessageId === command.replyMessageId && request.toolCallId === command.toolCallId
    )
    if (existing) {
      if (existing.status === 'pending') {
        await this.projectPausedToolCall(command.sessionId, command.replyMessageId, existing, command.args, command.toolName, command.stepIndex)
        return { status: 'pending', request: existing }
      }
      return { status: 'conflict', request: existing }
    }
    if (!this.store.createApprovalRequest) throw new Error('Approval request storage is unavailable')
    const now = this.approvalNow()
    const request: BasicChatApprovalRequest = {
      requestId: randomUUID(),
      sessionId: command.sessionId,
      runId: command.runId,
      replyMessageId: command.replyMessageId,
      toolCallId: command.toolCallId,
      toolName: command.toolName,
      workingDirectory,
      argumentsDigest: approvalArgumentsDigest(command.args),
      uiPayload: uiPayload(),
      policy,
      status: 'pending',
      createdAt: now,
      expiresAt: now + approvalTimeoutMs(this.readGlobalSettings?.()),
      ...(mcpCall && mcpInfo
        ? { mcp: { serverId: mcpInfo.serverId, configRevision: mcpInfo.configRevision } satisfies BasicChatApprovalMcpBinding }
        : {}),
    }
    if (!this.store.createApprovalRequest) throw new Error('Approval request storage is unavailable')
    const created = await this.store.createApprovalRequest(command.sessionId, request)
    if (!created) {
      const raced = (
        await this.store.readApprovalRequests?.(command.sessionId)
      )?.find((candidate) => candidate.replyMessageId === command.replyMessageId && candidate.toolCallId === command.toolCallId)
      if (!raced) throw new Error('Approval request could not be created')
      return raced.status === 'pending'
        ? { status: 'pending', request: raced }
        : { status: 'conflict', request: raced }
    }
    await this.projectPausedToolCall(command.sessionId, command.replyMessageId, request, command.args, command.toolName, command.stepIndex)
    return { status: 'pending', request }
  }

  /**
   * Answers a persisted approval request. The conditional pending transition,
   * expiry and binding revalidation run under the session lock so the first
   * answer wins and a second answer receives the resolved state as a conflict.
   */
  async answerApproval(raw: unknown): Promise<BasicChatApprovalAnswerResult> {
    const command = approvalAnswerSchema.parse(raw)
    const approvals = this.approvals
    if (!approvals) throw new Error('Main tool admission is not configured')
    if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
    // A resolved request never changes again: a second client's retry gets its
    // conflict promptly instead of queueing behind a resumed provider turn.
    const settled = await this.findApprovalRequest(command.sessionId, command.requestId)
    if (settled && settled.status !== 'pending') return { status: 'conflict', request: settled }
    return withSessionGenerationLock(command.sessionId, async () => {
      // Reserve the resumed turn's queue slot immediately: any delivery that
      // queues while the reviewed tool executes must land behind the resume.
      this.scheduleResume(command.sessionId)
      const now = this.approvalNow()
      const read = await this.readSession(command.sessionId)
      if (!read) throw new Error('Chat session does not exist')
      const request = (read.settings.approvalRequests ?? []).find(
        (candidate) => candidate.requestId === command.requestId
      )
      if (!request) throw new Error('Approval request does not exist')
      if (request.status !== 'pending') return { status: 'conflict', request }
      if (request.expiresAt <= now) {
        const expired = await this.transitionApproval(command.sessionId, request.requestId, (current) =>
          current.status === 'pending' && current.expiresAt <= now
            ? { ...current, status: 'expired', resolvedAt: now, resolutionReason: 'expired' }
            : undefined
        )
        if (!expired) {
          return {
            status: 'conflict',
            request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? request,
          }
        }
        this.cancelNestedExecution(expired)
        await this.projectResolvedApproval(command.sessionId, expired, { expired: true })
        await this.resumeAfterApproval(command.sessionId, expired.replyMessageId)
        return { status: 'expired', request: expired }
      }
      if (command.decision === 'deny') {
        const denied = await this.transitionApproval(command.sessionId, request.requestId, (current) =>
          current.status === 'pending'
            ? { ...current, status: 'denied', answeredBy: command.clientId, resolvedAt: now }
            : undefined
        )
        if (!denied) {
          return {
            status: 'conflict',
            request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? request,
          }
        }
        this.cancelNestedExecution(denied)
        await this.projectResolvedApproval(command.sessionId, denied, { answeredBy: command.clientId })
        await this.resumeAfterApproval(command.sessionId, denied.replyMessageId)
        return { status: 'denied', request: denied }
      }
      const safety = approvals.readSafetyLists()
      const currentPolicy = approvalPolicyContext(read.settings ?? {}, safety)
      const drift = approvalPolicyDrift(request.policy, currentPolicy)
      if (drift) {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          `Approval is no longer valid because ${drift}.`
        )
      }
      if (request.nested) {
        const boundRun = read.session.runs.find((candidate) => candidate.id === request.runId)
        if ((boundRun?.tainted === true) !== (request.policy.tainted ?? false)) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the run changed after untrusted tool output.'
          )
        }
        return await this.answerNestedApproval(command, read, request, currentPolicy, now)
      }
      const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
      const part = message && findPausedToolPart(message, request.toolCallId)
      if (!part || part.toolName !== request.toolName || part.state !== 'paused') {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          'Approval is no longer valid because the reviewed tool call is no longer available.'
        )
      }
      const args = part.args
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          'Approval is no longer valid because the reviewed tool arguments changed.'
        )
      }
      const partArgs = args as Record<string, unknown>
      if (approvalArgumentsDigest(partArgs) !== request.argumentsDigest) {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          'Approval is no longer valid because the reviewed tool arguments changed.'
        )
      }
      const partDirectory =
        typeof partArgs.workdir === 'string' && partArgs.workdir.trim()
          ? canonicalWorkingDirectory(partArgs.workdir)
          : request.workingDirectory
      if (partDirectory !== request.workingDirectory) {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          'Approval is no longer valid because the working directory changed.'
        )
      }
      const mcpPayload = request.uiPayload.type === 'mcp_tool_approval' ? request.uiPayload : undefined
      if (mcpPayload) {
        const boundRun = read.session.runs.find((candidate) => candidate.id === request.runId)
        if ((boundRun?.tainted === true) !== (request.policy.tainted ?? false)) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the run changed after untrusted tool output.'
          )
        }
        const serverState = approvals.mcp?.serverState(mcpPayload.serverId)
        if (!request.mcp || !serverState) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the MCP server is no longer configured.'
          )
        }
        if (!serverState.running) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the MCP server is not running.'
          )
        }
        if (serverState.configRevision !== request.mcp.configRevision) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the MCP server configuration changed.'
          )
        }
      }
      const policyCheck = evaluateMainHostToolAdmission({
        toolName: request.toolName,
        args: partArgs,
        safety,
        approvalMode: currentPolicy.approvalMode,
        tainted: request.policy.tainted ?? false,
        unattended: false,
        approved: false,
      })
      // A reviewed MCP request is the only path an unclassified remote tool may take;
      // any other policy denial (for example a blocked site) still invalidates it.
      const expectedRemoteDeny = mcpPayload !== undefined && policyCheck.reason === UNCLASSIFIED_REMOTE_TOOL_DENY_REASON
      if (policyCheck.outcome === 'denied' && !expectedRemoteDeny) {
        return await this.invalidateApproval(
          command.sessionId,
          request,
          command.clientId,
          policyCheck.reason ?? 'The policy no longer allows this call.'
        )
      }
      if (
        request.uiPayload.type === 'file_mutation_approval' &&
        request.uiPayload.editPreview?.version &&
        approvals.checkFileVersion
      ) {
        const filePath = typeof partArgs.file_path === 'string' ? partArgs.file_path : ''
        const stillMatches = await approvals.checkFileVersion({
          sessionId: command.sessionId,
          filePath,
          workingDirectory: request.workingDirectory,
          version: request.uiPayload.editPreview.version,
        })
        if (!stillMatches) {
          return await this.invalidateApproval(
            command.sessionId,
            request,
            command.clientId,
            'Approval is no longer valid because the file changed.'
          )
        }
      }
      const approved = await this.transitionApproval(command.sessionId, request.requestId, (current) =>
        current.status === 'pending'
          ? { ...current, status: 'approved', answeredBy: command.clientId, resolvedAt: now }
          : undefined
      )
      if (!approved) {
        return {
          status: 'conflict',
          request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? request,
        }
      }
      if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
      const intent = await this.store.updateApprovalRequest(command.sessionId, request.requestId, (current) =>
        current.status === 'approved' && !current.execution
          ? { ...current, execution: { intentAt: now } }
          : undefined
      )
      if (!intent.applied || !intent.request) {
        return {
          status: 'conflict',
          request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? approved,
        }
      }
      const intentRequest = intent.request
      let result: unknown
      try {
        if (request.toolName === 'scheduled_tasks') {
          const scheduled = this.approvals?.scheduledTasks?.()?.tools.scheduled_tasks
          if (!scheduled?.execute) throw new Error('Scheduled tasks are unavailable.')
          result = await scheduled.execute(partArgs, { toolCallId: request.toolCallId, messages: [] } as never)
        } else if (request.toolName === BUILT_IN_BROWSER_TOOL_NAME) {
          // An approved browser script runs on the side-panel page, under the run's origin scope.
          const boundRun = read.session.runs.find((candidate) => candidate.id === request.runId)
          const browserTool = this.mainHostBrowserTool(
            command.sessionId,
            request.runId,
            boundRun ? getMessageText(boundRun.user) : '',
            true
          ) as { execute?: (input: unknown, options: unknown) => Promise<unknown> } | undefined
          if (!browserTool?.execute) throw new Error('The built-in browser needs the app window open.')
          result = await browserTool.execute(partArgs, { toolCallId: request.toolCallId, messages: [] })
        } else {
        if (!approvals.executeTool) throw new Error('Tool execution is unavailable.')
        result = await approvals.executeTool({
          sessionId: command.sessionId,
          runId: request.runId,
          replyMessageId: request.replyMessageId,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          args: partArgs,
          workingDirectory: request.workingDirectory,
          workingDirectories: (read.settings.workingDirectories ?? []).filter((directory) =>
            directory.trim().length > 0
          ),
          approvalMode: currentPolicy.approvalMode,
          uiPayload: request.uiPayload,
        })
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        await this.projectResolvedApproval(command.sessionId, approved, { reason, error: true })
        const completed = await this.completeExecution(command.sessionId, request.requestId, 'failed')
        await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
        return { status: 'approved', request: completed ?? intentRequest, error: reason }
      }
      await this.projectToolCallResult(command.sessionId, approved, result)
      if (request.toolName === BUILT_IN_BROWSER_TOOL_NAME && !(result as { error?: unknown } | null)?.error) {
        // Page content taints the run, as a direct browser call does.
        await this.markRunTainted(command.sessionId, request.replyMessageId)
      }
      if (request.uiPayload.type === 'mcp_tool_approval' && mcpResultSucceeded(result)) {
        // Successful remote output taints the run durably; later policy contexts read it.
        await this.markRunTainted(command.sessionId, request.replyMessageId)
      }
      const completed = await this.completeExecution(command.sessionId, request.requestId, 'completed')
      await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
      return { status: 'approved', request: completed ?? intentRequest, result }
    })
  }

  /**
   * Answers a nested PTC request: executes the reviewed inner call once, hands
   * the result to the parked worker, and settles the outer part with the
   * program's outcome (or a second nested pause). A worker lost to a restart
   * returns an error outcome; the program itself is never replayed.
   */
  private async answerNestedApproval(
    command: z.infer<typeof approvalAnswerSchema>,
    read: BasicChatRead,
    request: BasicChatApprovalRequest,
    currentPolicy: BasicChatApprovalPolicyContext,
    now: number
  ): Promise<BasicChatApprovalAnswerResult> {
    const nested = request.nested
    if (!nested) throw new Error('Nested binding is missing')
    const approvals = this.approvals
    const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
    const part = message && findPausedToolPart(message, request.toolCallId)
    if (!part || part.toolName !== 'run_program' || part.state !== 'paused') {
      return await this.invalidateApproval(
        command.sessionId,
        request,
        command.clientId,
        'Approval is no longer valid because the reviewed tool call is no longer available.'
      )
    }
    if (approvalArgumentsDigest(nested.args) !== request.argumentsDigest) {
      return await this.invalidateApproval(
        command.sessionId,
        request,
        command.clientId,
        'Approval is no longer valid because the reviewed tool arguments changed.'
      )
    }
    const safety = approvals!.readSafetyLists()
    const policyCheck = evaluateMainHostToolAdmission({
      toolName: request.toolName,
      args: nested.args,
      safety,
      approvalMode: currentPolicy.approvalMode,
      tainted: request.policy.tainted ?? false,
      unattended: false,
      approved: false,
    })
    if (policyCheck.outcome === 'denied') {
      return await this.invalidateApproval(
        command.sessionId,
        request,
        command.clientId,
        policyCheck.reason ?? 'The policy no longer allows this call.'
      )
    }
    const approved = await this.transitionApproval(command.sessionId, request.requestId, (current) =>
      current.status === 'pending'
        ? { ...current, status: 'approved', answeredBy: command.clientId, resolvedAt: now }
        : undefined
    )
    if (!approved) {
      return {
        status: 'conflict',
        request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? request,
      }
    }
    if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
    const intent = await this.store.updateApprovalRequest(command.sessionId, request.requestId, (current) =>
      current.status === 'approved' && !current.execution
        ? { ...current, execution: { intentAt: now } }
        : undefined
    )
    if (!intent.applied || !intent.request) {
      return {
        status: 'conflict',
        request: (await this.findApprovalRequest(command.sessionId, request.requestId)) ?? approved,
      }
    }
    const intentRequest = intent.request
    let innerResult: unknown
    let failed = false
    let response: import('@shared/ptc/protocol').PtcBridgeResponse
    try {
      if (!approvals?.executeTool) throw new Error('Tool execution is unavailable.')
      innerResult = await approvals.executeTool({
        sessionId: command.sessionId,
        runId: request.runId,
        replyMessageId: request.replyMessageId,
        toolCallId: nested.callId,
        toolName: request.toolName,
        args: nested.args,
        workingDirectory: request.workingDirectory,
        workingDirectories: (read.settings.workingDirectories ?? []).filter((directory) =>
          directory.trim().length > 0
        ),
        approvalMode: currentPolicy.approvalMode,
        uiPayload: request.uiPayload,
      })
      response = { callId: nested.callId, ok: true, result: innerResult ?? null }
    } catch (error) {
      failed = true
      response = {
        callId: nested.callId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    const completed = await this.completeExecution(
      command.sessionId,
      request.requestId,
      failed ? 'failed' : 'completed'
    )
    const host = approvals?.ptc
    if (!host) {
      this.ptcProgress.delete(request.toolCallId)
      await this.projectResolvedToolCall(command.sessionId, request.replyMessageId, {
        toolCallId: request.toolCallId,
        toolName: 'run_program',
        result: { error: 'Programmatic tool calling is unavailable.' },
      })
      await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
      return { status: 'approved', request: completed ?? intentRequest, result: innerResult }
    }
    const resumed = await host.resume(nested.executionId, nested.callId, response)
    if (resumed.status === 'paused') {
      await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
      return { status: 'approved', request: completed ?? intentRequest, result: innerResult }
    }
    const outcome = resumed.outcome
    if (outcome.status === 'paused') {
      await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
      return { status: 'approved', request: completed ?? intentRequest, result: innerResult }
    }
    this.ptcProgress.delete(request.toolCallId)
    await this.projectResolvedToolCall(command.sessionId, request.replyMessageId, {
      toolCallId: request.toolCallId,
      toolName: 'run_program',
      result: ptcOutcomeModelResult(outcome),
      state: outcome.status === 'error' ? 'error' : 'result',
    })
    await this.resumeAfterApproval(command.sessionId, request.replyMessageId)
    return { status: 'approved', request: completed ?? intentRequest, result: innerResult }
  }

  /** Reads a session's approval requests, evaluating expiry first. */
  async readApprovals(raw: unknown): Promise<BasicChatApprovalRequest[]> {
    const command = approvalReadSchema.parse(raw)
    if (!this.store.readApprovalRequests) throw new Error('Approval request storage is unavailable')
    const now = this.approvalNow()
    for (const request of await this.store.readApprovalRequests(command.sessionId)) {
      if (request.status !== 'pending' || request.expiresAt > now) continue
      if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
      const expired = await this.transitionApproval(command.sessionId, request.requestId, (current) =>
        current.status === 'pending' && current.expiresAt <= now
          ? { ...current, status: 'expired', resolvedAt: now, resolutionReason: 'expired' }
          : undefined
      )
      if (expired) {
        this.cancelNestedExecution(expired)
        await this.projectResolvedApproval(command.sessionId, expired, { expired: true })
        this.scheduleDrain(command.sessionId)
      }
    }
    return await this.store.readApprovalRequests(command.sessionId)
  }

  /** Restart recovery: expiry, projection reconciliation and unknown-outcome review. */
  async recoverApprovals(): Promise<void> {
    if (!this.store.readApprovalSessionIds) return
    for (const sessionId of await this.store.readApprovalSessionIds()) {
      await withSessionGenerationLock(sessionId, () => this.reconcileApprovalSession(sessionId))
    }
  }

  private async reconcileApprovalSession(sessionId: string): Promise<void> {
    const read = await this.readSession(sessionId)
    if (!read) return
    await this.reconcileInterruptedMainHostTools(sessionId, read)
    const now = this.approvalNow()
    for (const request of read.settings.approvalRequests ?? []) {
      if (request.status === 'pending') {
        if (request.expiresAt <= now) {
          const expired = await this.transitionApproval(sessionId, request.requestId, (current) =>
            current.status === 'pending' && current.expiresAt <= now
              ? { ...current, status: 'expired', resolvedAt: now, resolutionReason: 'expired' }
              : undefined
          )
          if (expired) {
            this.cancelNestedExecution(expired)
            await this.projectResolvedApproval(sessionId, expired, { expired: true })
          }
          continue
        }
        const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
        const part = message && findPausedToolPart(message, request.toolCallId)
        if (message && part?.state === 'paused') continue
        if (message && part) {
          await this.projectPausedToolCall(
            sessionId,
            request.replyMessageId,
            request,
            part.args as Record<string, unknown> | undefined,
            request.toolName,
            typeof part.stepIndex === 'number' ? part.stepIndex : undefined
          )
        }
        continue
      }
      if (request.nested && request.status === 'approved' && request.execution?.outcome) {
        // The inner call finished but the parked program never settled: the
        // program outcome is unknown and is never re-run.
        const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
        const part = message && findPausedToolPart(message, request.toolCallId)
        if (part?.state === 'paused') {
          await this.projectUnknownOutcome(sessionId, request)
        }
        continue
      }
      if (request.status === 'approved' && !request.execution?.outcome) {
        const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
        const part = message && findPausedToolPart(message, request.toolCallId)
        if (part?.state === 'result' && part.pauseReason === undefined) {
          if (request.uiPayload.type === 'mcp_tool_approval' && mcpResultSucceeded(part.result)) {
            await this.markRunTainted(sessionId, request.replyMessageId)
          }
          await this.completeExecution(sessionId, request.requestId, 'completed')
          continue
        }
        if (part?.state === 'error' && part.pauseReason === undefined) {
          await this.completeExecution(sessionId, request.requestId, 'failed')
          continue
        }
        if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
        const unknown = await this.store.updateApprovalRequest(sessionId, request.requestId, (current) =>
          current.status === 'approved' && !current.execution?.outcome
            ? {
                ...current,
                execution: {
                  intentAt: current.execution?.intentAt ?? now,
                  completedAt: now,
                  outcome: 'unknown',
                },
              }
            : undefined
        )
        if (unknown.applied && unknown.request) {
          await this.projectUnknownOutcome(sessionId, unknown.request)
        }
        continue
      }
      if (request.status === 'denied' || request.status === 'expired') {
        const message = read.messages.find((candidate) => candidate.id === request.replyMessageId)
        const part = message && findPausedToolPart(message, request.toolCallId)
        if (part?.state === 'paused') {
          await this.projectResolvedApproval(sessionId, request, { expired: request.status === 'expired' })
        }
        continue
      }
      if (request.status === 'approved' && request.execution?.outcome === 'unknown') {
        await this.projectUnknownOutcome(sessionId, request)
      }
    }
  }

  /**
   * Crash recovery for main-host loop calls that were executing when the app
   * stopped: a part left in the live `call` state has an unknown outcome. It is
   * never re-run; it is projected as an outcome-unknown error.
   */
  private async reconcileInterruptedMainHostTools(sessionId: string, read: BasicChatRead): Promise<void> {
    for (const run of read.session.runs) {
      const reply = run.reply
      const interrupted = reply.contentParts.filter(
        (part): part is Extract<MessageContentParts[number], { type: 'tool-call' }> =>
          part.type === 'tool-call' && part.state === 'call'
      )
      if (interrupted.length === 0) continue
      const ids = new Set(interrupted.map((part) => part.toolCallId))
      await this.updateReplyMessage(sessionId, reply.id, (current) => {
        const contentParts = current.contentParts.map((part) => {
          if (part.type !== 'tool-call' || !ids.has(part.toolCallId)) return part
          return {
            ...part,
            state: 'error' as const,
            pauseReason: undefined,
            result: { error: 'Outcome unknown. The tool may have run before the app restarted.' },
            duration: undefined,
          }
        })
        return {
          ...current,
          contentParts,
          ...(current.basicChatRun
            ? { basicChatRun: { ...current.basicChatRun, status: 'interrupted' as const } }
            : {}),
        }
      })
    }
  }

  private async findApprovalRequest(
    sessionId: string,
    requestId: string
  ): Promise<BasicChatApprovalRequest | undefined> {
    return (await this.store.readApprovalRequests?.(sessionId))?.find((request) => request.requestId === requestId)
  }

  private async transitionApproval(
    sessionId: string,
    requestId: string,
    update: (request: BasicChatApprovalRequest) => BasicChatApprovalRequest | undefined
  ): Promise<BasicChatApprovalRequest | undefined> {
    if (!this.store.updateApprovalRequest) throw new Error('Approval request storage is unavailable')
    const result = await this.store.updateApprovalRequest(sessionId, requestId, update)
    if (!result.applied) return undefined
    this.emitApproval(result.request)
    return result.request
  }

  private async completeExecution(
    sessionId: string,
    requestId: string,
    outcome: 'completed' | 'failed'
  ): Promise<BasicChatApprovalRequest | undefined> {
    const now = this.approvalNow()
    const result = await this.store.updateApprovalRequest?.(sessionId, requestId, (current) =>
      current.execution && !current.execution.outcome
        ? { ...current, execution: { ...current.execution, completedAt: now, outcome } }
        : undefined
    )
    return result?.applied ? result.request : undefined
  }

  private async invalidateApproval(
    sessionId: string,
    request: BasicChatApprovalRequest,
    clientId: string,
    reason: string
  ): Promise<BasicChatApprovalAnswerResult> {
    const now = this.approvalNow()
    const denied = await this.transitionApproval(sessionId, request.requestId, (current) =>
      current.status === 'pending'
        ? {
            ...current,
            status: 'denied',
            answeredBy: clientId,
            resolvedAt: now,
            resolutionReason: reason,
          }
        : undefined
    )
    if (!denied) {
      return {
        status: 'conflict',
        request: (await this.findApprovalRequest(sessionId, request.requestId)) ?? request,
      }
    }
    this.cancelNestedExecution(denied)
    await this.projectResolvedApproval(sessionId, denied, { reason, answeredBy: clientId })
    await this.resumeAfterApproval(sessionId, denied.replyMessageId)
    return { status: 'denied', request: denied, reason }
  }

  private async projectPausedToolCall(
    sessionId: string,
    replyMessageId: string,
    request: BasicChatApprovalRequest,
    args: Record<string, unknown> | undefined,
    toolName: string,
    stepIndex?: number
  ): Promise<void> {
    await this.updateReplyMessage(sessionId, replyMessageId, (current) => {
      const part = findPausedToolPart(current, request.toolCallId)
      const argsValue = args ?? (part?.args as Record<string, unknown> | undefined)
      if (part?.state === 'paused' && JSON.stringify(part.pauseReason) === JSON.stringify(request.uiPayload)) {
        return this.withWaitingProjection(current)
      }
      return this.withWaitingProjection(
        this.upsertToolCallPart(current, {
          toolCallId: request.toolCallId,
          toolName: typeof part?.toolName === 'string' ? part.toolName : toolName,
          args: argsValue,
          state: 'paused',
          pauseReason: request.uiPayload,
          result: undefined,
          startTime: undefined,
          duration: undefined,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
        })
      )
    })
    this.emitApproval(request)
  }

  /**
   * Projects a resolved approval. A denial/expiry is batch-scoped like the
   * renderer: every paused approval part of the same tool step is refused.
   */
  private async projectResolvedApproval(
    sessionId: string,
    request: BasicChatApprovalRequest,
    options: { expired?: boolean; reason?: string; error?: boolean; answeredBy?: string } = {}
  ): Promise<void> {
    const batchToolCallIds: string[] = []
    await this.updateReplyMessage(sessionId, request.replyMessageId, (current) => {
      const selected = findPausedToolPart(current, request.toolCallId)
      const stepIndex = selected?.stepIndex
      const contentParts = current.contentParts.map((part) => {
        if (part.type !== 'tool-call') return part
        if (options.error) {
          if (part.toolCallId !== request.toolCallId) return part
          return {
            ...part,
            state: 'error' as const,
            pauseReason: undefined,
            result: { error: options.reason ?? 'Tool execution failed.' },
            startTime: undefined,
            duration: undefined,
          }
        }
        const isTarget = part.toolCallId === request.toolCallId
        const inBatch = isTarget || (stepIndex !== undefined && part.stepIndex === stepIndex)
        if (!inBatch || part.state !== 'paused') return part
        batchToolCallIds.push(part.toolCallId)
        const result = isTarget
          ? approvalDeniedResult(request.uiPayload, options.expired ? undefined : options.reason, options.expired === true)
          : {
              error: options.expired
                ? 'The approval expired.'
                : options.reason
                  ? `Approval denied: ${options.reason}`
                  : 'Approval denied by user.',
            }
        return {
          ...part,
          state: 'error' as const,
          pauseReason: undefined,
          result,
          startTime: undefined,
          duration: undefined,
        }
      })
      return this.withResolvedProjection({ ...current, contentParts })
    })
    if (options.error || batchToolCallIds.length === 0) return
    // Batch-scoped refusal: pending sibling requests of the same tool step are
    // resolved together so no orphaned request stays answerable.
    const now = this.approvalNow()
    for (const sibling of (await this.store.readApprovalRequests?.(sessionId)) ?? []) {
      if (
        sibling.status !== 'pending' ||
        sibling.replyMessageId !== request.replyMessageId ||
        sibling.requestId === request.requestId ||
        !batchToolCallIds.includes(sibling.toolCallId)
      ) {
        continue
      }
      await this.transitionApproval(sessionId, sibling.requestId, (current) =>
        current.status === 'pending'
          ? {
              ...current,
              status: 'denied',
              ...(options.answeredBy ? { answeredBy: options.answeredBy } : {}),
              resolvedAt: now,
              resolutionReason: options.expired ? 'expired' : 'batch-denied',
            }
          : undefined
      )
    }
  }

  private async projectUnknownOutcome(sessionId: string, request: BasicChatApprovalRequest): Promise<void> {
    await this.projectResolvedToolCall(sessionId, request.replyMessageId, {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      result: { error: 'Outcome unknown. The tool may have run before the app restarted.' },
    })
  }

  private async projectToolCallResult(
    sessionId: string,
    request: BasicChatApprovalRequest,
    result: unknown
  ): Promise<void> {
    await this.projectResolvedToolCall(sessionId, request.replyMessageId, {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      result,
      state: 'result',
    })
  }

  /**
   * Durable intent before a main-loop tool executes: the reply keeps a live
   * generating checkpoint while the call's part carries its execution start.
   */
  private async recordToolCallIntent(
    sessionId: string,
    replyMessageId: string,
    input: { toolCallId: string; toolName: string; args: Record<string, unknown>; startTime: number }
  ): Promise<void> {
    await this.updateReplyMessage(sessionId, replyMessageId, (current) =>
      this.upsertToolCallPart(current, {
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        args: input.args,
        state: 'call',
        pauseReason: undefined,
        result: undefined,
        startTime: input.startTime,
      })
    )
  }

  /** Durable completion after a result is produced; never changes the run's generating state. */
  private async recordToolCallOutcome(
    sessionId: string,
    replyMessageId: string,
    input: {
      toolCallId: string
      toolName: string
      args: Record<string, unknown>
      result: unknown
      state: 'result' | 'error'
      startTime?: number
      duration?: number
    }
  ): Promise<void> {
    await this.updateReplyMessage(sessionId, replyMessageId, (current) =>
      this.upsertToolCallPart(current, {
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        args: input.args,
        state: input.state,
        pauseReason: undefined,
        result: input.result,
        ...(input.startTime !== undefined ? { startTime: input.startTime } : {}),
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
      })
    )
  }

  private async projectResolvedToolCall(
    sessionId: string,
    replyMessageId: string,
    input: {
      toolCallId: string
      toolName: string
      args?: Record<string, unknown>
      result: unknown
      state?: 'result' | 'error'
    }
  ): Promise<void> {
    await this.updateReplyMessage(sessionId, replyMessageId, (current) =>
      this.withResolvedProjection(
        this.upsertToolCallPart(current, {
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          args: input.args ?? (findPausedToolPart(current, input.toolCallId)?.args as Record<string, unknown> | undefined),
          state: input.state ?? 'error',
          pauseReason: undefined,
          result: input.result,
          duration: undefined,
        })
      )
    )
  }

  /** Persists run taint on the reply row so it survives restart and later policy contexts. */
  private async markRunTainted(sessionId: string, replyMessageId: string): Promise<void> {
    await this.updateReplyMessage(sessionId, replyMessageId, (current) =>
      current.basicChatRun ? { ...current, basicChatRun: { ...current.basicChatRun, tainted: true } } : current
    )
  }

  private async updateReplyMessage(
    sessionId: string,
    messageId: string,
    updater: (message: import('@shared/types').Message) => import('@shared/types').Message
  ): Promise<void> {
    if (!this.store.updateMessage) throw new Error('Approval projection storage is unavailable')
    await this.store.updateMessage(sessionId, messageId, (current) => {
      if (!current) throw new Error('Chat reply message does not exist')
      return updater(current as import('@shared/types').Message)
    })
  }

  private upsertToolCallPart(
    message: import('@shared/types').Message,
    patch: {
      toolCallId: string
      toolName: string
      args?: Record<string, unknown>
      state: 'call' | 'paused' | 'result' | 'error'
      pauseReason?: BasicChatApprovalUiPayload
      result?: unknown
      startTime?: number
      duration?: number
      stepIndex?: number
    }
  ): import('@shared/types').Message {
    const contentParts = [...message.contentParts]
    const index = contentParts.findIndex(
      (part) => part.type === 'tool-call' && part.toolCallId === patch.toolCallId
    )
    const existing = index >= 0 ? (contentParts[index] as Extract<(typeof contentParts)[number], { type: 'tool-call' }>) : undefined
    const nextPart = {
      ...(existing ?? {}),
      type: 'tool-call' as const,
      toolCallId: patch.toolCallId,
      toolName: existing?.toolName ?? patch.toolName,
      ...(patch.args !== undefined ? { args: patch.args } : existing?.args !== undefined ? { args: existing.args } : {}),
      state: patch.state,
      progress: patch.state === 'paused' ? existing?.progress : undefined,
      ...(patch.pauseReason !== undefined ? { pauseReason: patch.pauseReason } : { pauseReason: undefined }),
      ...(patch.result !== undefined ? { result: patch.result } : { result: undefined }),
      ...(patch.startTime !== undefined ? { startTime: patch.startTime } : { startTime: undefined }),
      ...(patch.duration !== undefined ? { duration: patch.duration } : {}),
      ...(patch.stepIndex !== undefined ? { stepIndex: patch.stepIndex } : {}),
    }
    if (index >= 0) contentParts[index] = nextPart
    else contentParts.push(nextPart)
    return { ...message, contentParts } as import('@shared/types').Message
  }

  private withWaitingProjection(message: import('@shared/types').Message): import('@shared/types').Message {
    return {
      ...message,
      generating: false,
      finishReason: 'tool-call-paused',
      status: [],
      ...(message.basicChatRun ? { basicChatRun: { ...message.basicChatRun, status: 'waiting' as const } } : {}),
    }
  }

  private withResolvedProjection(message: import('@shared/types').Message): import('@shared/types').Message {
    return {
      ...message,
      generating: false,
      finishReason: undefined,
      ...(message.basicChatRun ? { basicChatRun: { ...message.basicChatRun, status: 'interrupted' as const } } : {}),
    }
  }

  /** Whether a durable approval request is still awaiting an answer for this session. */
  private async hasPendingApproval(sessionId: string): Promise<boolean> {
    const requests = (await this.store.readApprovalRequests?.(sessionId)) ?? []
    return requests.some((request) => request.status === 'pending')
  }

  /**
   * The browser tool of a main-host run (7i): read, snapshot and run on the conversation's side-panel
   * pages, and guide, which serves the built-in-browser skill. Upload and screenshots stay renderer-only.
   * Under run history a script runs under the run's origin scope with any non-blocked origin allowed:
   * the user approved the script (or chose Full Access), and pages need their own APIs and CAPTCHAs.
   */
  private mainHostBrowserTool(
    sessionId: string,
    runId: string,
    userText: string,
    hasParseLink: boolean
  ): ToolSet[string] | undefined {
    const browser = this.approvals?.browser?.(sessionId)
    if (!browser) return undefined
    const commandOf = (input: unknown) => (input as { command?: unknown } | null)?.command
    return {
      description: describeBrowserTool({ hasParseLink, screenshot: false, guide: true, upload: false }),
      inputSchema: browserToolInputSchema(['read', 'snapshot', 'run', 'guide']),
      execute: async (rawInput: unknown, options: { abortSignal?: AbortSignal }) => {
        const input = rawInput as BrowserToolInput
        const signal = options?.abortSignal
        const command = commandOf(input)
        if (command === 'guide') return { guide: builtInBrowserSkillBody({ screenshot: false }) }
        if (command === 'snapshot') return snapshotBrowserPage(browser, input, signal)
        if (command === 'read') return readBrowserPage(browser, input, signal)
        if (command !== 'run') return { error: `The ${String(command)} command is not available here.` }
        if (process.env.VITE_RUN_HISTORY !== '1') return runBrowserScript(browser, input, signal)
        const tabId = input.page?.split('.', 1)[0]
        const tab = (await browser.getTabs()).tabs.find(({ id }) => id === tabId)
        const pageOrigin = tab && !tab.loading ? browserNetworkOrigin(tab.url) : undefined
        if (!runId || !pageOrigin) {
          return { status: 'not_started', error: 'Read the current browser page before running a script.' }
        }
        return runBrowserScript(browser, input, signal, {
          runId,
          pageOrigin,
          userOrigins: originsFromUserText(userText),
          actionOrigins: [],
          // Approved (or Full Access) scripts may reach the page's APIs, CAPTCHAs and other sites; blocked sites stay blocked.
          anyOrigin: true,
        })
      },
      toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => {
        const command = commandOf(options.input)
        if (command === 'guide') {
          const guide = (options.output as { guide?: unknown } | null)?.guide
          return { type: 'text', value: typeof guide === 'string' ? guide : JSON.stringify(options.output) }
        }
        if (command === 'snapshot') return browserSnapshotModelOutput(options)
        return command === 'run' ? browserJsonModelOutput(options) : browserReadModelOutput(options)
      },
    } as unknown as ToolSet[string]
  }

  /** The main-host toolset for a work-mode session; undefined outside work mode or when unconfigured. */
  private async mainHostToolsFor(
    settings: SessionSettings | undefined,
    sessionId: string,
    copilotId?: string
  ): Promise<ToolSet | undefined> {
    if (!this.approvals?.executeTool) return undefined
    // Chat mode gets the toolset the renderer offered outside agent mode: web search,
    // session attachments and memory. File, command, program, skill, download and MCP
    // tools stay Work Mode only.
    const workMode = settings?.agentMode?.value === 'on'
    const fullAccess = resolveCommandApprovalMode(settings) === 'full_access'
    const sandboxAvailable = process.platform !== 'win32'
    // Resolved before the definitions loop so the attachment gate reads durable state once.
    const retrievalAttachmentIds = this.approvals.attachmentRag
      ? await this.approvals.attachmentRag().attachmentIds(sessionId)
      : []
    const tools: ToolSet = {}
    for (const definition of mainHostToolDefinitions({ platform: process.platform, fullAccess, sandboxAvailable })) {
      if (
        !workMode &&
        !(MAIN_HOST_NETWORK_READ_TOOLS as readonly string[]).includes(definition.name) &&
        !(MAIN_HOST_ATTACHMENT_RAG_TOOLS as readonly string[]).includes(definition.name)
      )
        continue
      // run_program is offered only when the main-host PTC bridge is wired.
      if (definition.name === 'run_program' && !this.approvals?.ptc) continue
      // Web tools follow the global Web Search toggle, as on the renderer path.
      if (
        (definition.name === 'web_search' || definition.name === 'parse_link') &&
        this.readGlobalSettings?.().extension?.webSearch?.enabled === false
      )
        continue
      // Web tools are offered only when main owns search-provider settings.
      if ((MAIN_HOST_NETWORK_READ_TOOLS as readonly string[]).includes(definition.name) && !this.approvals?.webTools)
        continue
      // Skill tools are offered only when main owns the skills service, the same
      // feature availability gate the renderer applies to load_skill/install_skill.
      if ((MAIN_HOST_SKILL_TOOLS as readonly string[]).includes(definition.name) && !this.approvals?.skills)
        continue
      // Attachment retrieval tools follow the renderer gate exactly: main owns the
      // RAG service and the session references indexed retrieval-mode attachments.
      if ((MAIN_HOST_ATTACHMENT_RAG_TOOLS as readonly string[]).includes(definition.name)) {
        if (!this.approvals?.attachmentRag || retrievalAttachmentIds.length === 0) continue
      }
      // File delivery follows the renderer's code-execution gate: main owns an available
      // session sandbox. Work mode (agent mode on) is already required above.
      if ((MAIN_HOST_DOWNLOAD_TOOLS as readonly string[]).includes(definition.name)) {
        if (!this.approvals?.sandboxCode) continue
      }
      tools[definition.name] = {
        description: definition.description,
        inputSchema: validatedToolSchema(
          definition.inputSchema,
          definition.normalize ? { normalize: definition.normalize } : {}
        ),
      }
    }
    // Memory tools in both modes (Slice 7l.2); their execute closures stay in main.
    const memorySet = await this.approvals.memory?.(copilotId).catch(() => undefined)
    if (memorySet) {
      for (const [name, tool] of Object.entries(memorySet.tools)) {
        tools[name] = {
          // The persistent-memory guidance the renderer put in its instructions rides on save_memory.
          description: name === 'save_memory' ? `${tool.description}\n${memorySet.description.trim()}` : tool.description,
          inputSchema: tool.inputSchema,
        } as ToolSet[string]
      }
    }
    // The built-in browser, in both modes, on the pages the side panel shows; execute stays in main.
    const browserTool = this.mainHostBrowserTool(sessionId, '', '', 'parse_link' in tools)
    if (browserTool) {
      tools[BUILT_IN_BROWSER_TOOL_NAME] = { description: browserTool.description, inputSchema: browserTool.inputSchema } as ToolSet[string]
    }
    // Scheduled tasks (Phase 2), in both modes; execute stays in main.
    for (const [name, tool] of Object.entries(this.approvals.scheduledTasks?.()?.tools ?? {})) {
      tools[name] = { description: tool.description, inputSchema: tool.inputSchema } as ToolSet[string]
    }
    // The chat's attached knowledge base, in both modes; execute stays in main.
    const knowledgeBaseSet = await this.approvals.knowledgeBase?.(sessionId).catch(() => undefined)
    for (const [name, tool] of Object.entries(knowledgeBaseSet?.tools ?? {})) {
      tools[name] = { description: tool.description, inputSchema: tool.inputSchema } as ToolSet[string]
    }
    if (!workMode) return Object.keys(tools).length > 0 ? tools : undefined
    // MCP tool schemas come from the main-owned service; execute closures stay in main.
    for (const [name, tool] of Object.entries(this.approvals.mcp?.getAvailableTools() ?? {})) {
      if (!isMcpToolName(name)) continue
      tools[name] = {
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.title ? { title: tool.title } : {}),
        inputSchema: tool.inputSchema,
      } as ToolSet[string]
    }
    return tools
  }

  /**
   * Runs `run_program` through the main-host PTC bridge: the worker lives in a
   * child process driven in-process, and every bridge request is admitted and
   * executed by main. Returns paused once a nested approval request has been
   * persisted and projected on the outer tool part.
   */
  private async executeRunProgramCall(
    call: BasicChatToolExecutionInput,
    settings: SessionSettings,
    tainted: boolean,
    unattended: boolean,
    onTaint: () => void
  ): Promise<{ status: 'paused' } | { status: 'outcome'; outcome: Exclude<PtcExecOutcome, { status: 'paused' }> }> {
    const host = this.approvals?.ptc
    if (!host) throw new Error('Programmatic tool calling is unavailable.')
    const context: PtcCallContext = {
      sessionId: call.sessionId,
      runId: call.runId,
      replyMessageId: call.replyMessageId,
      toolCallId: call.toolCallId,
      ...(call.stepIndex !== undefined ? { stepIndex: call.stepIndex } : {}),
      replyArgs: call.args,
      settings,
      tainted,
      unattended,
      onTaint,
      ...(call.signal ? { signal: call.signal } : {}),
    }
    const dispatch = (request: PtcBridgeRequest): Promise<PtcInnerDispatchResult> =>
      this.dispatchPtcBridgeCall(request, context)
    const run = async (input: BasicChatToolExecutionInput): Promise<MainPtcRunResult> => {
      const code = typeof input.args.code === 'string' ? input.args.code : ''
      const timeout =
        typeof input.args.timeout === 'number' && input.args.timeout > 0 ? input.args.timeout : undefined
      const executionId = `main-ptc-${input.toolCallId}-${Date.now().toString(36)}`
      // Stop kills the worker process tree, not just the wait for it.
      const abort = () => {
        host.cancel(executionId)
      }
      if (input.signal?.aborted) {
        return {
          status: 'outcome',
          outcome: {
            status: 'cancelled',
            consoleOutput: '',
            consoleTruncated: false,
            usage: { bridgeCalls: 0, consoleChars: 0, durationMs: 0 },
          },
        }
      }
      if (input.signal) input.signal.addEventListener('abort', abort, { once: true })
      try {
        return await host.start(
          {
            executionId,
            sessionId: input.sessionId,
            toolCallId: input.toolCallId,
            code,
            ...(timeout !== undefined ? { timeoutMs: Math.min(Math.floor(timeout), PTC_MAX_TIMEOUT_MS) } : {}),
          },
          dispatch
        )
      } finally {
        input.signal?.removeEventListener('abort', abort)
      }
    }
    const { executeMainHostTool } = await import('./main-host-tool-executor')
    const result = await executeMainHostTool({ ...call, toolName: 'run_program' }, { ptc: { run } })
    if (!result || typeof result !== 'object' || !('status' in result)) {
      throw new Error('Programmatic tool calling returned an invalid result.')
    }
    const runResult = result as MainPtcRunResult | PtcExecOutcome
    if (runResult.status === 'paused') return { status: 'paused' }
    const outcome = runResult.status === 'outcome' ? runResult.outcome : runResult
    if (outcome.status === 'paused') return { status: 'paused' }
    return { status: 'outcome', outcome }
  }

  /**
   * One bridged inner call: main admission decides, allowed calls run through
   * the main executor seam, and a call that needs approval becomes a persisted
   * nested request bound to the paused outer tool part.
   */
  private async dispatchPtcBridgeCall(
    request: PtcBridgeRequest,
    context: PtcCallContext
  ): Promise<PtcInnerDispatchResult> {
    if (!(PTC_TOOLS as readonly string[]).includes(request.tool)) {
      return { status: 'denied', error: `${String(request.tool)} is not available inside run_program.` }
    }
    const args =
      request.input && typeof request.input === 'object' && !Array.isArray(request.input)
        ? (request.input as Record<string, unknown>)
        : {}
    await this.recordPtcProgress(context, request.tool)
    const safety = this.approvals!.readSafetyLists()
    const approvalMode = resolveCommandApprovalMode(context.settings)
    const workingDirectories = (context.settings.workingDirectories ?? []).filter((d) => d.trim().length > 0)
    const decision = evaluateMainHostToolAdmission({
      toolName: request.tool,
      args,
      safety,
      approvalMode,
      tainted: context.tainted,
      unattended: context.unattended,
      approved: false,
    })
    if (decision.outcome === 'denied') {
      return { status: 'denied', error: decision.reason ?? 'The call was denied by policy.' }
    }
    if (decision.outcome === 'allowed') {
      if (!this.approvals?.executeTool) return { status: 'denied', error: 'Tool execution is unavailable.' }
      const workingDirectory = resolveApprovalWorkingDirectory({ args }, context.settings)
      const result = await this.approvals.executeTool({
        sessionId: context.sessionId,
        runId: context.runId,
        replyMessageId: context.replyMessageId,
        toolCallId: request.callId,
        toolName: request.tool,
        args,
        workingDirectory,
        workingDirectories,
        approvalMode,
        tainted: context.tainted,
        unattended: context.unattended,
        ...(context.signal ? { signal: context.signal } : {}),
      })
      if (
        (MAIN_HOST_FILE_READ_TOOLS as readonly string[]).includes(request.tool) ||
        (MAIN_HOST_NETWORK_READ_TOOLS as readonly string[]).includes(request.tool) ||
        (MAIN_HOST_SKILL_READ_TOOLS as readonly string[]).includes(request.tool) ||
        (MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS as readonly string[]).includes(request.tool)
      ) {
        // Same taint rule as direct main-host reads: a successful read taints the run.
        context.tainted = true
        context.onTaint()
        await this.markRunTainted(context.sessionId, context.replyMessageId)
      }
      return { status: 'allowed', result: result ?? null }
    }
    const workingDirectory = resolveApprovalWorkingDirectory({ args }, context.settings)
    let payload: BasicChatApprovalUiPayload
    try {
      payload = approvalUiPayload(request.tool, args, workingDirectory, {
        sessionId: context.sessionId,
        shell: runCommandShellForPlatform(),
        ...(this.approvals?.resolveCommandRetry ? { resolveCommandRetry: this.approvals.resolveCommandRetry } : {}),
      })
    } catch {
      payload = {
        type: 'user_exec_approval',
        command: typeof args.command === 'string' ? args.command : '',
        workdir: workingDirectory,
      }
    }
    const now = this.approvalNow()
    const nestedRequest: BasicChatApprovalRequest = {
      requestId: randomUUID(),
      sessionId: context.sessionId,
      runId: context.runId,
      replyMessageId: context.replyMessageId,
      toolCallId: context.toolCallId,
      toolName: request.tool,
      workingDirectory,
      argumentsDigest: approvalArgumentsDigest(args),
      uiPayload: payload,
      policy: approvalPolicyContext(context.settings, safety, context.tainted),
      status: 'pending',
      createdAt: now,
      expiresAt: now + approvalTimeoutMs(this.readGlobalSettings?.()),
      nested: {
        executionId: request.executionId,
        callId: request.callId,
        callIndex: request.callIndex,
        args,
      },
    }
    if (!this.store.createApprovalRequest) throw new Error('Approval request storage is unavailable')
    await this.store.createApprovalRequest(context.sessionId, nestedRequest)
    await this.projectPausedToolCall(
      context.sessionId,
      context.replyMessageId,
      nestedRequest,
      context.replyArgs,
      'run_program',
      context.stepIndex
    )
    return {
      status: 'paused',
      payload,
      pause: ptcPausedInfoFor({
        payload,
        callId: request.callId,
        callIndex: request.callIndex,
        tool: request.tool,
        args,
      }),
    }
  }

  /** Records one bridged operation on the outer part and pushes the progress event. */
  private async recordPtcProgress(context: PtcCallContext, tool: string): Promise<void> {
    const existing = this.ptcProgress.get(context.toolCallId)
    const progress = existing
      ? { ...existing, operations: existing.operations + 1, lastTool: tool }
      : { operations: 1, lastTool: tool, startedAt: this.approvalNow() }
    this.ptcProgress.set(context.toolCallId, progress)
    try {
      await this.updateReplyMessage(context.sessionId, context.replyMessageId, (current) => ({
        ...current,
        contentParts: current.contentParts.map((part) =>
          part.type === 'tool-call' && part.toolCallId === context.toolCallId ? { ...part, progress } : part
        ),
      }))
    } catch {
      // Observation only: a missing projection must not fail the program.
    }
    this.approvals?.onToolProgress?.({
      sessionId: context.sessionId,
      toolCallId: context.toolCallId,
      progress,
    })
  }

  /** Deny/expiry/invalidation cancels the parked worker instead of waiting for its watchdog. */
  private cancelNestedExecution(request: BasicChatApprovalRequest): void {
    if (!request.nested) return
    this.approvals?.ptc?.cancel(request.nested.executionId)
    this.ptcProgress.delete(request.toolCallId)
  }

  private async validateMainHostToolArguments(
    tools: ToolSet,
    toolName: string,
    args: unknown
  ): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: string }> {
    const tool = tools[toolName]
    if (!tool) return { ok: false, error: `Tool "${toolName}" is not available.` }
    const schema = tool.inputSchema as { validate?: (value: unknown) => unknown }
    let validation: unknown = { success: true, value: args }
    if (typeof schema?.validate === 'function') validation = await schema.validate(args)
    const outcome = validation as { success: boolean; value?: unknown; error?: Error }
    if (!outcome.success) return { ok: false, error: outcome.error?.message ?? 'Invalid tool arguments.' }
    const value = outcome.value
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'Tool arguments must be an object.' }
    }
    return { ok: true, value: value as Record<string, unknown> }
  }

  /** Model messages for one completed tool step: its assistant text/tool calls plus their results. */
  private mainHostStepMessages(stepParts: MessageContentParts): ModelMessage[] {
    type ToolCallPart = Extract<MessageContentParts[number], { type: 'tool-call' }>
    const completed = stepParts.filter(
      (part): part is ToolCallPart =>
        part.type === 'tool-call' && (part.state === 'result' || part.state === 'error')
    )
    const assistantContent: unknown[] = []
    for (const part of stepParts) {
      if (part.type === 'text' && part.text) {
        assistantContent.push({ type: 'text', text: part.text })
      } else if (part.type === 'tool-call' && (part.state === 'result' || part.state === 'error')) {
        assistantContent.push({
          type: 'tool-call',
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: toolCallInput(part.args),
        })
      }
    }
    const messages: ModelMessage[] = []
    if (assistantContent.length > 0) {
      messages.push({ role: 'assistant', content: assistantContent } as ModelMessage)
    }
    if (completed.length > 0) {
      messages.push({
        role: 'tool',
        content: completed.map((part) => ({
          type: 'tool-result' as const,
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          output: toolResultOutput(part),
        })),
      } as ModelMessage)
    }
    return messages
  }

  /** Replays a persisted reply's tool steps (used when resuming after an approval). */
  private mainHostResumeMessages(parts: MessageContentParts): ModelMessage[] {
    const groups: MessageContentParts[] = []
    const byStep = new Map<number, MessageContentParts>()
    for (const part of parts) {
      if (part.type !== 'text' && part.type !== 'tool-call') continue
      const step = part.stepIndex ?? 0
      let group = byStep.get(step)
      if (!group) {
        group = []
        byStep.set(step, group)
        groups.push(group)
      }
      group.push(part)
    }
    return groups.flatMap((group) => this.mainHostStepMessages(group))
  }

  /**
   * Continues the provider turn after an approval is answered. A still-pending
   * sibling keeps the run waiting; otherwise the reviewed results are replayed
   * into the conversation and the next provider step runs.
   */
  /**
   * Model prompt for prior messages: user turns keep inline data-URL images
   * when the model supports vision (otherwise an available OCR text stands in),
   * matching the renderer conversion for stored image parts.
   */
  private historyPrompt(messages: readonly Message[], vision: boolean): ModelMessage[] {
    const prompt: ModelMessage[] = []
    for (const message of messages) {
      const status = message.basicChatRun?.status
      if (status && status !== 'completed') continue
      if (message.role === 'system' || message.role === 'assistant') {
        prompt.push({ role: message.role, content: getMessageText(message) })
      } else if (message.role === 'user') {
        const content = this.userPromptContent(getMessageText(message), message.contentParts ?? [], vision)
        prompt.push({ role: 'user', content } as ModelMessage)
      }
    }
    return prompt
  }

  private userPromptContent(
    text: string,
    contentParts: MessageContentParts,
    vision: boolean
  ): string | Array<{ type: 'text'; text: string } | { type: 'image'; image: string; mediaType: string }> {
    const images: Array<{ type: 'text'; text: string } | { type: 'image'; image: string; mediaType: string }> = []
    for (const part of contentParts) {
      if (part.type !== 'image') continue
      if (vision) {
        const image = dataUrlImagePart(part.storageKey)
        if (image) {
          images.push(image)
          continue
        }
      }
      if (part.ocrResult) images.push({ type: 'text', text: `This is an image, OCR Result: \n${part.ocrResult}` })
    }
    if (images.length === 0) return text
    return [{ type: 'text', text }, ...images]
  }

  /**
   * Reserves the resumed turn's place in the session lock queue while the
   * approval answer still holds the lock, before any other waiter (a queue
   * drain for a message sent during a slow approved command) can queue. The
   * reserved task only runs after the answer task finishes (result projected),
   * and `mark` must be called before the answer returns or the task is a no-op.
   */
  private readonly resumePlans = new Map<string, { replyMessageId?: string }>()

  /** Starts an approval answer's lock hold; the answer marks the plan to resume. */
  private scheduleResume(sessionId: string): void {
    const plan: { replyMessageId?: string } = {}
    this.resumePlans.set(sessionId, plan)
    void withSessionGenerationLock(sessionId, async () => {
      if (this.resumePlans.get(sessionId) === plan) this.resumePlans.delete(sessionId)
      const replyMessageId = plan.replyMessageId
      if (!replyMessageId) return
      try {
        await this.runResumedTurn(sessionId, replyMessageId)
      } catch (error) {
        await this.projectResumeFailure(sessionId, replyMessageId, error)
      }
    })
  }

  /** Marks the answer's reserved resume; a no-op when the answer does not resume. */
  private resumeAfterApproval(sessionId: string, replyMessageId: string): void {
    const plan = this.resumePlans.get(sessionId)
    if (plan) {
      plan.replyMessageId = replyMessageId
      return
    }
    // No answer lock hold owns a reserved task (not reachable from the approval paths).
    this.scheduleResume(sessionId)
    this.resumePlans.get(sessionId)!.replyMessageId = replyMessageId
  }

  /**
   * Visible terminal state for a paused reply whose continuation could not
   * run: the reply stops generating with an error and the failure is reported.
   */
  private async projectResumeFailure(
    sessionId: string,
    replyMessageId: string,
    error: unknown,
    message?: string
  ): Promise<void> {
    const reason = message ?? 'The reply could not be resumed. Send a message to continue.'
    this.reportError(error instanceof Error ? error : new Error(reason))
    try {
      await this.updateReplyMessage(sessionId, replyMessageId, (current) => ({
        ...current,
        generating: false,
        finishReason: 'error',
        error: reason,
        status: [],
        ...(current.basicChatRun ? { basicChatRun: { ...current.basicChatRun, status: 'failed' as const } } : {}),
      }))
    } catch (projectionError) {
      this.reportError(projectionError)
    }
  }

  private async runResumedTurn(sessionId: string, replyMessageId: string): Promise<void> {
    const read = await this.readSession(sessionId)
    if (!read) {
      await this.projectResumeFailure(
        sessionId,
        replyMessageId,
        new Error('Chat session no longer exists.'),
        'The chat session no longer exists.'
      )
      return
    }
    const reply = read.messages.find((candidate) => candidate.id === replyMessageId)
    if (!reply) {
      await this.projectResumeFailure(
        sessionId,
        replyMessageId,
        new Error('Paused reply no longer exists.'),
        'The paused reply no longer exists.'
      )
      return
    }
    if (reply.contentParts.some((part) => part.type === 'tool-call' && part.state === 'paused')) {
      // A sibling call of the same step is still awaiting its answer: keep waiting.
      // Without a pending request the paused part is orphaned and must not stall silently.
      const pending = (await this.store.readApprovalRequests?.(sessionId))?.some(
        (request) => request.status === 'pending' && request.replyMessageId === replyMessageId
      )
      if (!pending) {
        await this.projectResumeFailure(
          sessionId,
          replyMessageId,
          new Error('The paused tool call has no pending approval.'),
          'The paused tool call has no pending approval. Send a message to continue.'
        )
        return
      }
      await this.updateReplyMessage(sessionId, replyMessageId, (current) => this.withWaitingProjection(current))
      return
    }
    // A duplicate or late resume (for example two answered calls of one paused
    // batch) must not run the provider again over an already settled reply.
    const durableStatus = reply.basicChatRun?.status
    if (durableStatus === 'completed' || durableStatus === 'canceled' || durableStatus === 'failed') return
    const settings = read.settings ?? {}
    if (!(await this.mainHostToolsFor(settings, sessionId))) {
      await this.projectResumeFailure(
        sessionId,
        replyMessageId,
        new Error('Work mode is no longer enabled for this session.'),
        'Work mode is no longer enabled. Send a message to continue.'
      )
      return
    }
    const run = read.session.runs.find((candidate) => candidate.reply.id === replyMessageId)
    if (!run) {
      await this.projectResumeFailure(
        sessionId,
        replyMessageId,
        new Error('The paused run no longer exists.'),
        'The paused run no longer exists. Send a message to continue.'
      )
      return
    }
    const history = read.messages.filter((message) => message.id !== replyMessageId)
    const provider = await this.resolveProvider(read.session.selection)
    const preparation = this.preparePrompt
      ? await this.preparePrompt({
          session: { id: sessionId, folderId: read.session.folderId, ...(read.session.copilotId ? { copilotId: read.session.copilotId } : {}) },
          settings,
          messages: history,
          targetMsgIx: Math.max(0, history.length - 1),
          effectiveAgentMode: 'on',
          persist: () => {},
        })
      : undefined
    const prompt = this.historyPrompt(
      applyConversationPrompt(history, preparation?.conversationPrompt, read.session.copilotId),
      provider.model.isSupportVision?.() ?? false
    )
    if (preparation?.instructions) prompt.unshift({ role: 'system', content: preparation.instructions })
    prompt.push(...this.mainHostResumeMessages(reply.contentParts))
    await this.updateReplyMessage(sessionId, replyMessageId, (current) => ({
      ...current,
      generating: true,
      finishReason: undefined,
      status: [],
      ...(current.basicChatRun ? { basicChatRun: { ...current.basicChatRun, status: 'running' as const } } : {}),
    }))
    const resumedReply: Message = {
      ...reply,
      generating: true,
      finishReason: undefined,
      status: [],
      basicChatRun: {
        id: run.id,
        commandId: run.commandId,
        userId: run.user.id,
        status: 'running',
        ...(run.tainted || reply.basicChatRun?.tainted ? { tainted: true } : {}),
      },
    }
    const controller = new AbortController()
    this.active.set(run.id, controller)
    this.activeRunSessions.set(run.id, sessionId)
    this.mirrorRun?.({
      sessionId,
      userMessageId: run.user.id,
      replyId: replyMessageId,
      status: 'running',
      provider: read.session.selection.provider,
      model: read.session.selection.modelId,
    })
    const session: BasicChatSession = {
      id: sessionId,
      selection: read.session.selection,
      ...(read.session.copilotId ? { copilotId: read.session.copilotId } : {}),
      runs: read.session.runs,
    }
    try {
      await this.generate(
        session,
        { ...run, status: 'running', reply: resumedReply },
        provider,
        prompt,
        controller.signal,
        run.user.id,
        settings
      )
    } finally {
      this.active.delete(run.id)
      this.activeRunSessions.delete(run.id)
      const final = await this.store.read(sessionId).catch(() => undefined)
      const persisted = final?.session.runs.find((candidate) => candidate.id === run.id)
      this.mirrorRun?.({
        sessionId,
        userMessageId: run.user.id,
        replyId: replyMessageId,
        status: persisted?.status ?? 'failed',
        ...this.takeToolCounts(run.id, persisted?.status ?? 'failed'),
      })
    }
  }

  cancel(raw: unknown): boolean {
    const controller = this.active.get(readId.parse(raw))
    if (!controller || controller.signal.aborted) return false
    controller.abort()
    return true
  }

  /** Cancels the active main-host run of a chat session (HTTP holds a chat id). */
  cancelSession(sessionId: string): boolean {
    for (const [runId, owner] of this.activeRunSessions) {
      if (owner !== sessionId) continue
      const controller = this.active.get(runId)
      if (controller && !controller.signal.aborted) {
        controller.abort()
        return true
      }
    }
    return false
  }

  /**
   * Durable pending work that must keep the app alive with no desktop window:
   * a running turn, an active Judge review, a non-empty durable queue, or an
   * unexpired pending approval request. Read from the store each time.
   */
  async hasPendingWork(): Promise<boolean> {
    if (this.active.size > 0) return true
    if (this.judgeControls.size > 0) return true
    for (const sessionId of await this.store.readQueuedSessionIds()) {
      if ((await this.store.readQueuedRequests(sessionId)).length > 0) return true
    }
    if (this.store.readApprovalSessionIds && this.store.readApprovalRequests) {
      const now = this.approvalNow()
      for (const sessionId of await this.store.readApprovalSessionIds()) {
        for (const request of await this.store.readApprovalRequests(sessionId)) {
          if (request.status === 'pending' && request.expiresAt > now) return true
        }
      }
    }
    return false
  }

  async send(raw: unknown): Promise<BasicChatSendResult> {
    const command = commandSchema.parse(raw)
    let accept!: (result: BasicChatSendResult) => void
    let reject!: (error: unknown) => void
    const admission = new Promise<BasicChatSendResult>((resolve, fail) => {
      accept = resolve
      reject = fail
    })
    let admitted = false
    // The busy-check must run before the lock is acquired: the generation lock is
    // held for the whole turn, so a second send for a busy session would only
    // reach its own check after the first turn had already settled. This mirrors
    // the compaction command's deferIfBusy peek.
    if (hasPendingSessionGeneration(command.sessionId)) {
      void this.enqueueSend(command).then(accept, reject)
      return await admission
    }
    void withSessionGenerationLock(command.sessionId, () =>
      this.admitSend(command, (run) => {
        admitted = true
        accept(structuredClone(run))
      })
    ).then(
      // A fulfillment here is only reached without admission via the in-lock
      // re-check's enqueue path (a generation that started between the pre-lock
      // peek and lock acquisition). Once admitted, the task's eventual
      // fulfillment (finishing after generate()) is stale and must not touch
      // the already-settled admission promise.
      (value) => {
        if (!admitted) accept(value as BasicChatSendResult)
      },
      (error: unknown) => {
        // Pre-admission failure: the caller is still waiting and must see it.
        // Post-admission failure (inside generate() or its finally): admission
        // already settled via onAdmitted, so this is reported, not surfaced
        // through the (already-resolved) admission promise.
        if (admitted) this.reportError(error)
        else reject(error)
      }
    )
    return await admission
  }

  /** The projected client-visible queue snapshot: entries in order and pause reason. */
  async readQueue(raw: unknown): Promise<BasicChatQueueState> {
    return this.queuedState(sessionIdSchema.parse(raw))
  }

  /** Removes one queued entry; the final removal clears the queue's pause state. */
  async removeQueued(raw: unknown): Promise<BasicChatQueueState> {
    const command = queueEntryCommandSchema.parse(raw)
    await this.store.removeQueuedRequest(command.sessionId, command.entryId)
    const remaining = await this.store.readQueuedRequests(command.sessionId)
    if (remaining.length === 0) this.resetQueueState(command.sessionId)
    return this.queuedState(command.sessionId)
  }

  /** Edit-in-place of a not-yet-delivering queued message; keeps its position. */
  async updateQueued(raw: unknown): Promise<BasicChatQueueState> {
    const command = updateQueuedCommandSchema.parse(raw)
    const entries = await this.store.readQueuedRequests(command.sessionId)
    const entry = entries.find((candidate) => candidate.id === command.entryId)
    const replace = this.store.replaceQueuedRequest?.bind(this.store)
    if (!entry || entry.kind !== 'message' || entry.inFlight || !replace) {
      return this.queuedState(command.sessionId)
    }
    if (entry.text !== command.text) {
      await replace(command.sessionId, { ...entry, text: command.text })
    }
    return this.queuedState(command.sessionId)
  }

  /** Clear pending entries, leaving an in-flight delivery durable until it confirms. */
  async clearQueued(raw: unknown): Promise<BasicChatQueueState> {
    const sessionId = sessionIdSchema.parse(raw)
    const entries = await this.store.readQueuedRequests(sessionId)
    for (const entry of entries) {
      if (!(entry.kind === 'message' && entry.inFlight === true)) {
        await this.store.removeQueuedRequest(sessionId, entry.id)
      }
    }
    const remaining = await this.store.readQueuedRequests(sessionId)
    if (remaining.length === 0) this.resetQueueState(sessionId)
    return this.queuedState(sessionId)
  }

  /** "Send now" on a paused queue: release the terminal-state gate and drain again. */
  async resumeQueue(raw: unknown): Promise<BasicChatQueueState> {
    const sessionId = sessionIdSchema.parse(raw)
    this.queuedPaused.delete(sessionId)
    this.queuedDeliveryAttempts.delete(sessionId)
    this.queuedForceResume.add(sessionId)
    this.scheduleDrain(sessionId)
    return this.queuedState(sessionId)
  }

  private async queuedState(sessionId: string): Promise<BasicChatQueueState> {
    const entries = await this.store.readQueuedRequests(sessionId)
    const pausedReason = this.queuedPaused.get(sessionId)
    return pausedReason ? { entries, pausedReason } : { entries }
  }

  private resetQueueState(sessionId: string): void {
    this.queuedPaused.delete(sessionId)
    this.queuedDeliveryAttempts.delete(sessionId)
    this.queuedForceResume.delete(sessionId)
    const timer = this.queuedDrains.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.queuedDrains.delete(sessionId)
    }
  }

  /**
   * Flags one queued message as an explicit mid-stream steer request ("Send
   * now"). The durable flag is what the generation's steering boundary acts
   * on; this method only validates the request and wakes the active run.
   */
  async requestSteer(raw: unknown): Promise<boolean> {
    const command = steerCommandSchema.parse(raw)
    if (this.queuedPaused.has(command.sessionId)) return false
    // Only a running generation can consume a steer; an idle session's queued
    // item simply delivers in order when its turn comes.
    if (!hasPendingSessionGeneration(command.sessionId)) return false
    const setSteerRequested = this.store.setQueuedRequestSteerRequested?.bind(this.store)
    if (
      !setSteerRequested ||
      !this.store.insertMessageAfter ||
      !this.store.splitGeneratingReply ||
      !this.store.clearQueuedSteerRequests
    ) {
      return false
    }
    const queued = await this.store.readQueuedRequests(command.sessionId)
    const entry = queued.find(
      (candidate): candidate is Extract<BasicChatQueueEntry, { kind: 'message' }> =>
        candidate.kind === 'message' && candidate.id === command.entryId
    )
    if (!entry || entry.inFlight) return false
    await setSteerRequested(command.sessionId, entry.id, true)
    this.steerSignals.add(command.sessionId)
    return true
  }

  /**
   * The admission logic of `send`, assuming the caller already holds the
   * session's generation lock. `send` acquires the lock and delegates here;
   * queued delivery calls this directly, because re-acquiring the same
   * session's non-reentrant lock from inside itself would deadlock.
   */
  private async admitSend(
    command: z.infer<typeof commandSchema>,
    onAdmitted: (run: BasicChatRun) => void
  ): Promise<BasicChatSendResult | void> {
    {
      const initial = await this.store.read(command.sessionId)
      if (!initial) throw new Error('Chat session does not exist')
      if (initial.session.runs.some((run) => run.commandId === command.commandId)) {
        throw new Error('Chat command was already admitted')
      }
      if (initial.messages.some((message) => message.generating)) {
        // The pre-lock peek normally catches this; the re-check under the lock
        // covers a generation that started between the two.
        return await this.enqueueSend(command)
      }
      // A paused approval owns this session's turn: a new send waits in the
      // queue instead of being admitted into the paused turn.
      if (await this.hasPendingApproval(command.sessionId)) return await this.enqueueSend(command)
      // Automatic pre-send compaction check: a failed compression blocks the
      // send, matching the renderer's blocking threshold check.
      const compaction = await this.runCompaction(command.sessionId, { kind: 'automatic' }, undefined)
      if (compaction.status === 'failed') throw compactionFailureError(compaction.failure)
      // Started checks checkpoint the header even when planning ultimately skips.
      const read =
        compaction.status === 'skipped' && (compaction.reason === 'not_needed' || compaction.reason === 'busy')
          ? initial
          : (await this.store.read(command.sessionId)) ?? initial
      const { session, revision, messages, settings } = read
      const provider = await this.resolveProvider(session.selection)
      const userMessage = createMessage('user', command.text)
      if (command.voice) userMessage.voiceInput = true
      if (command.image) {
        userMessage.contentParts = [
          ...(userMessage.contentParts ?? []),
          { type: 'image', storageKey: imageDataUrl(command.image) },
        ]
      }
      const run: BasicChatRun = {
        id: randomUUID(),
        commandId: command.commandId,
        status: 'running',
        user: userMessage,
        reply: {
          ...createMessage('assistant'),
          generating: true,
          model: session.selection.modelId,
          suppressDesktopAutoRead: command.suppressDesktopAutoRead,
        },
      }
      // Prompt preparation seam: resolve the frozen snapshot and the instruction
      // section from authoritative data before admission. A freshly captured or
      // reloaded snapshot is deferred until after admission, then written with a
      // fence on the post-admission revision so a late write never clobbers a
      // newer session state.
      let pendingSnapshot: SessionPromptContextSnapshot | undefined
      const preparation = this.preparePrompt
        ? await this.preparePrompt({
            session: { id: session.id, copilotId: session.copilotId, ...(session.folderId ? { folderId: session.folderId } : {}) },
            settings: settings ?? {},
            messages: [...messages, run.user],
            targetMsgIx: messages.length,
            effectiveAgentMode: settings?.agentMode?.value === 'on' ? 'on' : 'off',
            persist: (snapshot) => {
              pendingSnapshot = snapshot
            },
          })
        : undefined
      const vision = provider.model.isSupportVision?.() ?? false
      const prompt: ModelMessage[] = this.historyPrompt(applyConversationPrompt(messages, preparation?.conversationPrompt, session.copilotId), vision)
      prompt.push({
        role: 'user',
        content: this.userPromptContent(command.text, command.image ? [{ type: 'image', storageKey: imageDataUrl(command.image) }] : [], vision),
      } as ModelMessage)
      if (command.voice) prompt.push({ role: 'user', content: wrapInSystemReminder(VOICE_MODE_INSTRUCTION) })
      if (preparation?.instructions) {
        prompt.unshift({ role: 'system', content: preparation.instructions })
      }
      let admitRevision = revision
      for (let attempt = 0; ; attempt++) {
        try {
          await this.store.admit(session.id, run, admitRevision)
          break
        } catch (error) {
          if (attempt >= 3 || !(error instanceof Error && error.name === 'SessionWriteConflictError')) throw error
          // Another header write (for example a send queued behind this one) moved the revision.
          // Retry only while the conversation itself is unchanged.
          const fresh = await this.readSession(session.id)
          if (!fresh || fresh.revision === null || fresh.messages.length !== messages.length) throw error
          admitRevision = fresh.revision
        }
      }
      if (pendingSnapshot && this.store.updateSessionSettings) {
        // Late-write fencing: the snapshot lands only if the session still
        // matches the state right after admission; a conflict skips the write.
        const current = await this.store.read(session.id)
        if (current) {
          await this.store.updateSessionSettings(
            session.id,
            { sessionPromptContextSnapshot: pendingSnapshot },
            current.revision
          )
        }
      }
      const controller = new AbortController()
      this.active.set(run.id, controller)
      this.activeRunSessions.set(run.id, command.sessionId)
      // Admission settles the caller here, independent of how the turn below
      // later finishes.
      onAdmitted(structuredClone(run))
      this.mirrorRun?.({
        sessionId: command.sessionId,
        userMessageId: run.user.id,
        replyId: run.reply.id,
        status: 'running',
        provider: session.selection.provider,
        model: session.selection.modelId,
      })
      try {
        await this.generate(session, run, provider, prompt, controller.signal, run.user.id, settings)
      } finally {
        this.active.delete(run.id)
        this.activeRunSessions.delete(run.id)
        const final = await this.store.read(command.sessionId).catch(() => undefined)
        const persisted = final?.session.runs.find((candidate) => candidate.id === run.id)
        this.mirrorRun?.({
          sessionId: command.sessionId,
          userMessageId: run.user.id,
          replyId: run.reply.id,
          status: persisted?.status ?? 'failed',
          ...this.takeToolCounts(run.id, persisted?.status ?? 'failed'),
        })
      }
    }
  }

  /**
   * Runs one credential-bearing auxiliary model call (auto title, context
   * summary or command assessment) on the main side. The operation takes one
   * scheduler permit like an admitted run; cancellation propagates to the
   * transport and the terminal state is this call's result or failure. Model
   * objects, JS callbacks and tool closures stay in the owning process: only
   * portable prompt data and JSON tool schemas cross the boundary.
   */
  private countToolAdmission(runId: string, status: BasicChatToolCallResult['status']): void {
    const counts = this.toolCounts.get(runId) ?? { admitted: 0, denied: 0, approvalRequired: 0 }
    if (status === 'allowed') counts.admitted += 1
    else if (status === 'denied') counts.denied += 1
    else if (status === 'pending') counts.approvalRequired += 1
    else return
    this.toolCounts.set(runId, counts)
  }

  /** Counts for a status mirror event; forgotten once the run is final (kept across an approval pause). */
  private takeToolCounts(runId: string, status: string): { toolCounts?: BasicChatRunToolCounts } {
    const counts = this.toolCounts.get(runId)
    if (status !== 'waiting') this.toolCounts.delete(runId)
    return counts ? { toolCounts: { ...counts } } : {}
  }

  async auxiliary(
    raw: unknown,
    abortSignal?: AbortSignal,
    onTextDelta?: (delta: string) => void,
    /** Runs inside a slot the caller already holds (a mid-run summary on the run's own provider). */
    options: { ownSlot?: boolean } = {}
  ): Promise<BasicChatAuxiliaryResult> {
    const command = auxiliaryCommandSchema.parse(raw)
    const auxStartedAt = Date.now()
    const operationId = command.operationId ?? randomUUID()
    const selection = command.selection ?? this.resolveAuxiliarySelection(command.purpose)
    if (!selection) {
      traceStep('[aux] failed', { purpose: command.purpose, error: 'No auxiliary model is configured' })
      throw new Error('No auxiliary model is configured')
    }
    const provider = await this.resolveProvider(selection)
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    abortSignal?.addEventListener('abort', forwardAbort, { once: true })
    this.active.set(operationId, controller)
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    try {
      const queuedAt = Date.now()
      if (!options.ownSlot) {
      this.scheduler.registerProvider(selection.provider, { concurrency: provider.concurrency })
      const queued = this.scheduler.enqueue({
        priority: auxiliaryPriority[command.purpose],
        providerId: selection.provider,
        model: selection.modelId,
        sessionKey: `auxiliary-${operationId}`,
      })
      handle = queued
      controller.signal.addEventListener('abort', cancelQueued, { once: true })
      const queuedTrace = setTimeout(() => {
        const status = handle?.status()
        traceStep('[aux] still queued', {
          purpose: command.purpose,
          provider: selection.provider,
          model: selection.modelId,
          state: status?.state,
          queuePosition: status?.queuePosition,
        })
      }, 15_000)
      try {
        await queued.whenRunning()
      } finally {
        clearTimeout(queuedTrace)
      }
      }
      const queuedMs = Date.now() - queuedAt
      controller.signal.throwIfAborted()
      const tools = command.tools?.length ? buildAuxiliaryTools(command.tools) : undefined
      const stream = watchStepStream(
        provider.model.chatStream(
          // Roles and content shapes are already zod-validated; the generic map
          // result needs the discriminated ModelMessage union as its target type.
          command.messages.map(({ role, content }): ModelMessage => ({ role, content }) as ModelMessage),
          {
            sessionId: command.sessionId,
            signal: controller.signal,
            agentMode: false,
            ...(tools ? { tools, maxSteps: command.maxSteps ?? 1 } : {}),
          }
        ),
        controller
      )
      let state = createInitialState()
      const callbacks = {
        onFileReceived: () => Promise.reject(new Error('Auxiliary chat does not support generated attachments')),
      }
      const auxPartTypes = new Set<string>()
      for await (const part of stream) {
        controller.signal.throwIfAborted()
        auxPartTypes.add(part.type)
        if (part.type === 'error') throw part.error
        if (part.type === 'finish' && part.finishReason === 'error')
          throw new Error('Provider reported a failed response')
        if (
          part.type !== 'text-start' &&
          part.type !== 'text-delta' &&
          part.type !== 'text-end' &&
          part.type !== 'tool-call' &&
          part.type !== 'finish'
        ) {
          continue
        }
        const result = await processStreamChunk(part, state, callbacks)
        state = result.state
        if (part.type === 'text-delta') onTextDelta?.(part.text)
      }
      controller.signal.throwIfAborted()
      const text = state.contentParts
        .filter((part): part is Extract<MessageContentParts[number], { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('')
      const toolCalls = state.contentParts
        .filter(
          (part): part is Extract<MessageContentParts[number], { type: 'tool-call' }> => part.type === 'tool-call'
        )
        .map((part) => ({ toolName: part.toolName, args: part.args }))
      traceStep('[aux] done', {
        purpose: command.purpose,
        model: selection.modelId,
        queuedMs,
        ms: Date.now() - auxStartedAt,
        textChars: text.length,
        ...(text.length === 0 ? { partTypes: [...auxPartTypes].join(',') } : {}),
      })
      return { id: operationId, text, toolCalls, ...(state.usage ? { usage: state.usage } : {}) }
    } catch (error) {
      traceStep('[aux] failed', {
        purpose: command.purpose,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      })
      if (controller.signal.aborted) throw new Error('Auxiliary generation canceled')
      // Failures reach the caller as safe categories only; detail goes to the host log.
      this.reportError(error)
      throw new Error('Auxiliary generation failed')
    } finally {
      abortSignal?.removeEventListener('abort', forwardAbort)
      controller.signal.removeEventListener('abort', cancelQueued)
      this.active.delete(operationId)
      handle?.markTerminated()
    }
  }

  /**
   * Runs one compaction against the durable session: the automatic threshold
   * check, a manual (optionally forced) summary, or generation-time compaction
   * bound to a generating reply. A busy session queues the request durably;
   * generation-time compaction runs alongside the in-flight turn by design.
   */
  async compact(raw: unknown): Promise<BasicChatCompactionResult> {
    const command = compactionCommandSchema.parse(raw)
    if (command.kind === 'generation') {
      if (!command.targetMessageId || !command.retainedToolCallId) {
        throw new Error('Generation compaction requires a target message and retained tool call')
      }
      const id = command.commandId ?? randomUUID()
      if (this.active.has(id)) throw new Error('Duplicate compaction command')
      const controller = new AbortController()
      this.active.set(id, controller)
      try {
        return await this.runCompaction(
          command.sessionId,
          {
            kind: 'generation',
            targetMessageId: command.targetMessageId,
            retainedToolCallId: command.retainedToolCallId,
          },
          command.prompt,
          id,
          controller.signal
        )
      } finally {
        this.active.delete(id)
      }
    }
    // Admission peek without the generation lock, mirroring the renderer: a
    // busy session queues instead of waiting for the in-flight turn to finish.
    // The header read carries the generating count without the snapshot check,
    // so a compaction admitted mid-generation never trips the read conflict.
    const header = await this.store.readSessionHeader(command.sessionId)
    if (!header) throw new Error('Chat session does not exist')
    const service = this.getCompactionService()
    const busy = async (): Promise<BasicChatCompactionResult> =>
      command.deferIfBusy
        ? { status: 'skipped', reason: 'busy' }
        : { status: 'queued', entryId: await this.queueCompaction(command) }
    // A pre-send draft must wait for the preceding turn. Queue deliveries
    // instead retain their place and retry when the host is free.
    const preSend = command.kind === 'automatic' && command.pendingText !== undefined
    if (
      !preSend &&
      ((command.deferIfBusy && hasPendingSessionGeneration(command.sessionId)) ||
        header.control.generatingAssistantCount > 0 ||
        service.isInProgress(command.sessionId))
    ) {
      return busy()
    }
    return withSessionGenerationLock(command.sessionId, async () => {
      // Re-check under the lock: the conversation may have changed since the peek.
      const currentHeader = await this.store.readSessionHeader(command.sessionId)
      if (!currentHeader) throw new Error('Chat session does not exist')
      if (
        currentHeader.control.generatingAssistantCount > 0 ||
        service.isInProgress(command.sessionId)
      ) {
        return busy()
      }
      const request: CompactionRequest =
        command.kind === 'manual' || command.force
          ? { kind: 'manual' }
          : {
              kind: 'automatic',
              ...(command.pendingText ? { pendingMessage: createMessage('user', command.pendingText) } : {}),
            }
      const result = await this.runCompaction(command.sessionId, request, command.prompt, command.commandId)
      // A completed compression must not leave accepted requests undelivered.
      await this.drainQueuedCompactions(command.sessionId)
      return result
    })
  }

  /**
   * Accepts a send into the session's durable queue. The item carries the send
   * identity (so a redelivery cannot admit it twice) and the newest message id
   * at enqueue time as its conversation anchor.
   */
  private async enqueueSend(command: z.infer<typeof commandSchema>): Promise<BasicChatSendResult> {
    const queued = await this.store.readQueuedRequests(command.sessionId)
    if (queued.some((entry) => entry.kind === 'message' && entry.commandId === command.commandId)) {
      return { status: 'queued', entryId: command.commandId }
    }
    if (queued.length >= MAX_QUEUED_BASIC_CHAT_REQUESTS) throw new Error('Chat queue is full')
    const read = await this.readSession(command.sessionId)
    // A duplicate of an already-admitted command must not become a second queue
    // entry: the drain would re-admit the same commandId and double-deliver.
    if (read?.session.runs.some((run) => run.commandId === command.commandId)) {
      throw new Error('Chat command was already admitted')
    }
    const anchorId = read?.messages.at(-1)?.id
    await this.store.queueRequest(command.sessionId, {
      kind: 'message',
      id: command.commandId,
      createdAt: Date.now(),
      text: command.text,
      commandId: command.commandId,
      ...(anchorId ? { conversationAnchorId: anchorId } : {}),
      ...(command.voice ? { voice: true } : {}),
      ...(command.image ? { image: { data: command.image.data, mime: command.image.mime } } : {}),
    })
    this.scheduleDrain(command.sessionId)
    return { status: 'queued', entryId: command.commandId }
  }

  // Delivery bookkeeping is per process: a restart retries a parked item from a
  // clean counter, which is why the item itself, not the counter, is durable.
  private readonly queuedDeliveryAttempts = new Map<string, number>()
  private readonly queuedDrains = new Map<string, ReturnType<typeof setTimeout>>()
  // Sessions whose renderer queue is mid-migration: recovery and drains wait on
  // the barrier and never read/write the queue beside the migration.
  private readonly queueMigrations = new Map<string, Promise<void>>()
  private readonly queuedPaused = new Map<string, BasicChatQueuePausedReason>()
  // "Send now" on a paused queue must release the stopped/error/agent-mode gate
  // once, matching the renderer queue's forceResume flag.
  private readonly queuedForceResume = new Set<string>()

  private consumeQueuedForceResume(sessionId: string): boolean {
    if (!this.queuedForceResume.has(sessionId)) return false
    this.queuedForceResume.delete(sessionId)
    return true
  }

  private scheduleDrain(sessionId: string, delay = 0): void {
    if (this.queueMigrations.has(sessionId)) return
    if (this.queuedDrains.has(sessionId)) return
    this.queuedDrains.set(
      sessionId,
      setTimeout(() => {
        this.queuedDrains.delete(sessionId)
        void this.drainQueuedMessages(sessionId).catch(this.reportError)
      }, delay)
    )
  }

  /**
   * Delivers queued sends in order. A deferred item (the session is still busy)
   * keeps its place and retries behind a backoff; a failed delivery parks the
   * queue after the attempt cap instead of dropping the message.
   */
  private async drainQueuedMessages(sessionId: string): Promise<void> {
    if (this.queuedPaused.has(sessionId) || this.queueMigrations.has(sessionId)) return
    let delay: number | undefined
    for (;;) {
      if (this.queueMigrations.has(sessionId)) return
      const [entry] = await this.store.readQueuedRequests(sessionId)
      if (!entry || entry.kind !== 'message') break
      if (this.queuedPaused.has(sessionId)) break
      try {
        const outcome = await this.deliverQueuedMessage(sessionId, entry)
        if (outcome.outcome === 'delivered' || outcome.outcome === 'stale') {
          this.queuedDeliveryAttempts.delete(sessionId)
          continue
        }
        if (outcome.outcome === 'discard') {
          await this.store.removeQueuedRequest(sessionId, entry.id)
          break
        }
        if (outcome.outcome === 'deferred') {
          delay = this.retryDelay((this.queuedDeliveryAttempts.get(sessionId) ?? 0) + 1)
          this.queuedDeliveryAttempts.set(sessionId, (this.queuedDeliveryAttempts.get(sessionId) ?? 0) + 1)
          break
        }
        // Blocked by a pending approval: stop draining without parking or
        // backing off; answering the approval schedules the drain again.
        if (outcome.outcome === 'blocked') break
        this.queuedPaused.set(sessionId, outcome.reason)
        break
      } catch (error) {
        const attempts = (this.queuedDeliveryAttempts.get(sessionId) ?? 0) + 1
        this.queuedDeliveryAttempts.set(sessionId, attempts)
        this.reportError(error)
        if (attempts >= MAX_QUEUED_DELIVERY_ATTEMPTS) this.queuedPaused.set(sessionId, 'error')
        else delay = this.retryDelay(attempts)
        break
      }
    }
    const remaining = await this.store.readQueuedRequests(sessionId)
    if (remaining.length === 0) {
      this.queuedDeliveryAttempts.delete(sessionId)
      this.queuedPaused.delete(sessionId)
      this.queuedForceResume.delete(sessionId)
      return
    }
    if (delay !== undefined) this.scheduleDrain(sessionId, delay)
  }

  private retryDelay(attempt: number): number {
    return Math.min(RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_RETRY_DELAY_MS)
  }

  /**
   * Delivers one queued send. The conversation anchor is checked against the
   * durable active path, so a fork or thread switch pauses the queue instead of
   * sending the message into the wrong context.
   */
  private async deliverQueuedMessage(
    sessionId: string,
    entry: Extract<BasicChatQueueEntry, { kind: 'message' }>
  ): Promise<
    | { outcome: 'delivered' }
    | { outcome: 'stale' }
    | { outcome: 'discard' }
    | { outcome: 'deferred' }
    | { outcome: 'blocked' }
    | { outcome: 'paused'; reason: BasicChatQueuePausedReason }
  > {
    return withSessionGenerationLock(sessionId, async () => {
      const queued = await this.store.readQueuedRequests(sessionId)
      const current = queued[0]
      if (!current || current.kind !== 'message' || current.id !== entry.id) return { outcome: 'stale' }
      // The snapshot was taken before this lock wait; use the entry as it is
      // now so edits and anchor changes made while the turn was running apply.
      entry = current
      const header = await this.store.readSessionHeader(sessionId)
      if (!header) return { outcome: 'discard' }
      if (header.control.generatingAssistantCount > 0) return { outcome: 'deferred' }
      // A pending approval pauses the turn: never deliver the next message into it.
      if (await this.hasPendingApproval(sessionId)) return { outcome: 'blocked' }
      if (entry.conversationAnchorId) {
        const source = await this.store.readSessionContextSource({ sessionId })
        if (!source) return { outcome: 'discard' }
        if (!source.pathMessageIds.includes(entry.conversationAnchorId)) {
          return { outcome: 'paused', reason: 'conversation-changed' }
        }
      }
      const read = await this.readSession(sessionId)
      if (!read) return { outcome: 'discard' }
      // The last assistant row decides the three terminal pause reasons; all
      // three are readable from durable storage, none needs renderer state.
      const lastAssistant = [...read.messages].reverse().find((message) => message.role === 'assistant')
      if (lastAssistant && !this.consumeQueuedForceResume(sessionId)) {
        if (lastAssistant.finishReason === 'canceled') return { outcome: 'paused', reason: 'stopped' }
        if (lastAssistant.error !== undefined || lastAssistant.errorCode !== undefined)
          return { outcome: 'paused', reason: 'error' }
        if (lastAssistant.finishReason === 'agent-mode-suggested')
          return { outcome: 'paused', reason: 'agent-mode-suggested' }
      }
      await this.store.markQueuedRequestInFlight(sessionId, entry.id, true)
      try {
        // A crash after admission leaves the user row and its reply row already
        // written together (one `admit` call), so resume that run instead of
        // admitting a second one.
        const admitted = read.session.runs.find((run) => run.commandId === entry.commandId)
        if (admitted) {
          await this.resumeAdmittedRun(sessionId, read, admitted)
        } else {
          // The lock is already held here; go straight to the admission logic
          // instead of through `send`, whose own acquisition would deadlock.
          await this.admitSend(
            {
              sessionId,
              commandId: entry.commandId,
              text: entry.text,
              ...(entry.voice ? { voice: true } : {}),
              ...(entry.image
                ? { image: entry.image as { data: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' } }
                : {}),
            },
            () => {}
          )
        }
      } finally {
        await this.store.markQueuedRequestInFlight(sessionId, entry.id, false)
      }
      await this.store.removeQueuedRequest(sessionId, entry.id)
      return { outcome: 'delivered' }
    })
  }

  /** Re-dispatches generation for a run whose admission already landed durably. */
  private async resumeAdmittedRun(
    sessionId: string,
    read: NonNullable<Awaited<ReturnType<BasicChatRunService['readSession']>>>,
    run: BasicChatRun
  ): Promise<void> {
    const session: BasicChatSession = { id: sessionId, selection: read.session.selection, runs: read.session.runs }
    const provider = await this.resolveProvider(session.selection)
    const prompt: ModelMessage[] = read.messages
      .filter((message) => message.id !== run.reply.id)
      .flatMap((message): ModelMessage[] =>
        message.role === 'user' || message.role === 'assistant' || message.role === 'system'
          ? [{ role: message.role, content: getMessageText(message) }]
          : []
      )
    const replyIndex = read.messages.findIndex((message) => message.id === run.reply.id)
    const preSteerAnchorId = (replyIndex > 0 ? read.messages[replyIndex - 1]?.id : undefined) ?? run.user.id
    await this.generate(
      session,
      { ...run, status: 'running' },
      provider,
      prompt,
      new AbortController().signal,
      preSteerAnchorId,
      read.settings
    )
  }

  private async queueCompaction(command: z.infer<typeof compactionCommandSchema>): Promise<string> {
    const entryId = command.commandId ?? randomUUID()
    await this.store.queueCompaction(command.sessionId, {
      kind: 'compaction',
      id: entryId,
      createdAt: Date.now(),
      ...(command.prompt ? { prompt: command.prompt } : {}),
      ...(command.force ? { force: true } : {}),
      ...(command.conversationAnchorId ? { conversationAnchorId: command.conversationAnchorId } : {}),
    })
    return entryId
  }

  /**
   * Session read tolerant of the storage's transient revision conflict: a
   * compaction admitted while a reply streams must not fail on a write that
   * landed between the context read and the snapshot read.
   */
  private async readSession(sessionId: string, attempts = 4): Promise<BasicChatRead | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.store.read(sessionId)
      } catch (error) {
        if (attempt + 1 >= attempts || !(error instanceof Error) || error.message !== 'Session changed while reading') {
          throw error
        }
      }
    }
  }

  // Serialize a session's progress and terminal writes, including back-to-back attempts.
  private readonly projectionWrites = new Map<string, Promise<void>>()

  private checkpointCompaction(sessionId: string, compaction: BasicChatCompactionRun) {
    const previous = this.projectionWrites.get(sessionId) ?? Promise.resolve()
    const write = previous
      .then(async () => {
        await this.store.checkpointCompaction(sessionId, compaction)
        this.mirrorCompaction?.({ sessionId, compaction })
      })
      .catch(this.reportError)
      .finally(() => {
        if (this.projectionWrites.get(sessionId) === write) this.projectionWrites.delete(sessionId)
      })
    this.projectionWrites.set(sessionId, write)
    return write
  }

  private async runCompaction(
    sessionId: string,
    request: CompactionRequest,
    prompt?: string,
    id: string = randomUUID(),
    abortSignal?: AbortSignal
  ): Promise<BasicChatCompactionResult> {
    const service = this.getCompactionService()
    // Restore the persisted baseline once per session per process, so a restart
    // does not compact again immediately after a committed compaction.
    if (!this.restoredBaselines.has(sessionId)) {
      this.restoredBaselines.add(sessionId)
      const read = await this.readSession(sessionId)
      if (read?.settings.compactionBaseline) {
        service.restoreCompactedSize(sessionId, read.settings.compactionBaseline as CompactedSize)
      }
    }
    let started = false
    let lastWrite = -Infinity
    let pending: ReturnType<typeof setTimeout> | undefined
    let latest = ''
    const running = (streamingText: string) =>
      this.checkpointCompaction(sessionId, {
        id, status: 'running', updatedAt: Date.now(), streamingText,
        error: null, summaryMessageId: null, retryPrompt: prompt,
      })
    const flush = () => {
      pending = undefined
      lastWrite = Date.now()
      const visible = latest.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '')
      void running(visible.trimEnd().slice(-4096))
    }
    const result = await service.run(sessionId, request, {
      abortSignal,
      prompt,
      onStart: () => {
        started = true
        void running('')
      },
      onStreamUpdate: (text) => {
        // Leading and trailing updates keep a paused stream replayable.
        latest = text
        if (pending !== undefined) return
        const delay = 500 - (Date.now() - lastWrite)
        if (delay <= 0) flush()
        else pending = setTimeout(flush, delay)
      },
    })
    if (pending !== undefined) clearTimeout(pending)
    if (started) {
      await this.checkpointCompaction(sessionId, {
        id,
        updatedAt: Date.now(),
        status: result.status === 'compacted' ? 'completed' : result.status === 'failed' ? 'failed' : 'idle',
        streamingText: '',
        error: result.status === 'failed' ? result.failure.message : null,
        retryPrompt: result.status === 'failed' ? prompt : undefined,
        // Full text lives in the committed summary row, never duplicated in the header.
        summaryMessageId: result.status === 'compacted' ? result.summaryMessageId : null,
      })
    }
    if (result.status === 'compacted') {
      try {
        await this.persistCompactionBaseline(sessionId)
      } catch {
        // Diagnostics must never change the committed compaction outcome.
      }
    }
    return result
  }

  /** Persists the size a committed compaction left, so the baseline survives restart. */
  private async persistCompactionBaseline(sessionId: string): Promise<void> {
    const header = await this.store.readSessionHeader(sessionId)
    if (!header) return
    const pressure = await this.measureCompactionPressure({
      sessionId,
      header: header.header,
      sessionSettings: header.header.settings ?? {},
      globalSettings: this.readGlobalSettings?.() ?? ({} as Settings),
      requestOverhead: { toolTokens: 0, extraSystemTokens: 0 },
    })
    if (!pressure) return
    await this.store.updateSessionSettings!(
      sessionId,
      {
        compactionBaseline: {
          tokens: pressure.tokens,
          threadId: header.activeThreadId,
          summaryMessageId: header.summary.lastSummaryMessageId,
          usableTokens: pressure.budget.usableTokens,
        },
      },
      null
    )
  }

  private getCompactionService(): CompactionService {
    return (this.compaction ??= new CompactionService({
      sessions: {
        getSessionHeader: async (sessionId) => {
          // Plan against the revision after the running checkpoint.
          await this.projectionWrites.get(sessionId)
          return this.store.readSessionHeader(sessionId)
        },
        getSessionContextSource: (request) => this.store.readSessionContextSource(request),
        getSessionSettings: async (_sessionId, header) => header.settings ?? {},
        commitSessionCompaction: (sessionId, operation) => this.store.commitCompaction(sessionId, operation),
      },
      settings: { getSettings: () => this.readGlobalSettings?.() ?? ({} as Settings) },
      policy: {
        measure: (input) => this.measureCompactionPressure(input),
        getCompactionContext: (source) => source.candidateMessages,
      },
      summaries: { generate: (input) => this.generateCompactionSummary(input) },
      createId: randomUUID,
    }))
  }

  /**
   * Main-host pressure estimate: sampled token estimation over the durable
   * conversation (plus the pending draft) against the configured or registry
   * context window. Engine-anchored calibration stays renderer-side for now.
   */
  /** The auto-compaction budget for a selection: configured or registry window, threshold, output reserve. */
  private compactionBudgetFor(
    selection: { provider: string; modelId: string },
    sessionSettings: SessionSettings,
    globalSettings: Settings
  ) {
    const configured = globalSettings.providers?.[selection.provider]?.models?.find(
      (model) => model.modelId === selection.modelId
    )?.contextWindow
    const metadata = getRegistryModelMeta(selection.provider, selection.modelId)
    return (
      getCompactionBudget(configured ?? metadata?.contextWindow ?? FALLBACK_CONTEXT_WINDOW_TOKENS, {
        compactionThreshold: globalSettings.compactionThreshold,
        maxOutputTokens: sessionSettings.maxTokens ?? metadata?.maxOutput,
      }) ?? null
    )
  }

  private async measureCompactionPressure(input: {
    sessionId: string
    header: SessionHeader
    sessionSettings: SessionSettings
    globalSettings: Settings
    pendingMessage?: Message
    requestOverhead: RequestOverheadTokens
  }): Promise<CompactionPressure | null> {
    const providerId = input.header.settings?.provider ?? input.globalSettings.defaultChatModel?.provider
    const modelId = input.header.settings?.modelId ?? input.globalSettings.defaultChatModel?.model
    if (!modelId) return null
    const read = await this.readSession(input.sessionId)
    if (!read) return null
    const messages = input.pendingMessage ? [...read.messages, input.pendingMessage] : read.messages
    const tokens =
      estimateTokens(
        messages.map((message) => getMessageText(message)).join('\n'),
        { ...(providerId ? { provider: providerId } : {}), modelId } as TokenModel
      ) + getRequestOverheadBeyond(input.requestOverhead)
    const configured =
      providerId !== undefined
        ? input.globalSettings.providers?.[providerId]?.models?.find((model) => model.modelId === modelId)
            ?.contextWindow
        : undefined
    const metadata = providerId !== undefined ? getRegistryModelMeta(providerId, modelId) : undefined
    const budget = getCompactionBudget(configured ?? metadata?.contextWindow ?? FALLBACK_CONTEXT_WINDOW_TOKENS, {
      compactionThreshold: input.globalSettings.compactionThreshold,
      maxOutputTokens: input.sessionSettings.maxTokens ?? metadata?.maxOutput,
    })
    if (!budget) return null
    return { tokens, budget }
  }

  /**
   * Main-host summary generation: the shared summarize prompt over the planned
   * messages, dispatched through the same auxiliary operation as the other
   * credential-bearing calls, with one ledger-shaped reservation.
   */
  private async generateCompactionSummary(
    input: Parameters<CompactionSummaryPort['generate']>[0]
  ): Promise<{ success: boolean; summary?: string; error?: Error }> {
    try {
      const read = await this.readSession(input.sessionId)
      if (!read) return { success: false, error: new Error('Chat session does not exist') }
      const globalSettings = this.readGlobalSettings?.() ?? ({} as Settings)
      const selection = this.resolveSummarySelection?.(read.settings) ?? read.session.selection
      const language = input.language ?? globalSettings.language ?? 'en'
      const promptMessages = summarizeConversation(input.messages, language, input.prompt)
      const messages = promptMessages.map((message) => ({
        role: message.role === 'system' || message.role === 'assistant' ? message.role : ('user' as const),
        content: getMessageText(message),
      }))
      const metadata = getRegistryModelMeta(selection.provider, selection.modelId)
      const subscription = selection.provider === subscriptionProviderId
      const local = selection.provider === 'ollama'
      const unmetered = local || subscription
      const inputRate = metadata?.costInput
      const outputRate = metadata?.costOutput
      const meter: BasicChatInferenceMeter = subscription
        ? 'subscription'
        : local
          ? 'local'
          : inputRate === 0 && outputRate === 0
            ? 'unmetered'
            : inputRate !== undefined && outputRate !== undefined
              ? 'priced'
              : 'unknown'
      const inputTokens = estimateTokens(JSON.stringify({ messages }), {
        provider: selection.provider,
        modelId: selection.modelId,
      })
      const costMicros = unmetered
        ? 0
        : inputRate !== undefined && outputRate !== undefined
          ? Math.ceil(inputTokens * inputRate + OUTPUT_RESERVE_TOKENS * outputRate)
          : undefined
      const requestId = randomUUID()
      if (this.reservation) {
        const decision = await this.reservation.reserveInference(
          input.sessionId,
          requestId,
          { tokens: inputTokens + OUTPUT_RESERVE_TOKENS, ...(costMicros !== undefined ? { costMicros } : {}) },
          meter
        )
        if (!decision.allowed) {
          return { success: false, error: new Error(`Summary budget exceeded (${decision.reason ?? 'unknown'})`) }
        }
      }
      let progress = ''
      // A mid-run summary on the running reply's provider uses the run's slot: queueing for
      // another would wait on the run itself, forever on a single-slot provider.
      const ownSlot = this.midRunCompactionProviders.get(input.sessionId) === selection.provider
      const result = await this.auxiliary(
        { purpose: 'summary', sessionId: input.sessionId, selection, messages },
        input.abortSignal,
        (delta) => {
          progress += delta
          input.onStreamUpdate?.(progress)
        },
        { ownSlot }
      )
      if (this.reservation) {
        const usage = result.usage
        const tokens =
          usage?.totalTokens ??
          (usage?.inputTokens !== undefined && usage?.outputTokens !== undefined
            ? usage.inputTokens + usage.outputTokens
            : undefined)
        await this.reservation.reconcileInference(input.sessionId, requestId, tokens !== undefined ? { tokens } : {})
      }
      return { success: true, summary: result.text.replace(/<think>[\s\S]*?<\/think>/gs, '').trim() }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  /**
   * Runs durable queued compaction requests FIFO; one failed compression must
   * not block the requests queued behind it.
   */
  private async drainQueuedCompactions(sessionId: string): Promise<void> {
    const service = this.getCompactionService()
    try {
      for (;;) {
        if (service.isInProgress(sessionId)) break
        const [entry] = await this.store.readQueuedCompactions(sessionId)
        if (!entry) break
        try {
          await this.runCompaction(sessionId, entry.force ? { kind: 'manual' } : { kind: 'automatic' }, entry.prompt)
        } finally {
          await this.store.removeQueuedCompaction(sessionId, entry.id)
        }
      }
    } catch (error) {
      this.reportError(error)
    }
  }

  /**
   * Runs one credential-bearing image paint on the main side. The operation
   * takes one scheduler permit like an admitted run; cancellation propagates
   * to the provider transport and in-flight images reach the caller through
   * onProgress as they complete. Only portable request data crosses the
   * boundary; reference resolution, persistence, progress projection and
   * resumption stay with the owning image service.
   */
  async imagePaint(
    raw: unknown,
    onProgress: (event: { operationId: string; image: string }) => void = () => {}
  ): Promise<BasicChatImagePaintResult> {
    const command = imagePaintCommandSchema.parse(raw)
    const operationId = command.operationId ?? randomUUID()
    const provider = await this.resolveProvider(command.selection)
    const controller = new AbortController()
    this.active.set(operationId, controller)
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    try {
      this.scheduler.registerProvider(command.selection.provider, { concurrency: provider.concurrency })
      handle = this.scheduler.enqueue({
        priority: 'interactive',
        providerId: command.selection.provider,
        model: command.selection.modelId,
        sessionKey: `image-${operationId}`,
      })
      controller.signal.addEventListener('abort', cancelQueued, { once: true })
      await handle.whenRunning()
      controller.signal.throwIfAborted()
      const images = await provider.model.paint(
        {
          prompt: command.prompt,
          ...(command.referenceImages?.length
            ? { images: command.referenceImages.map((imageUrl) => ({ imageUrl })) }
            : {}),
          num: command.num,
          ...(command.aspectRatio ? { aspectRatio: command.aspectRatio } : {}),
        },
        controller.signal,
        (picBase64) => {
          if (controller.signal.aborted) return
          onProgress({ operationId, image: picBase64 })
        }
      )
      controller.signal.throwIfAborted()
      return { id: operationId, images }
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Image generation canceled')
      // Failures reach the caller as safe categories only; detail goes to the host log.
      this.reportError(error)
      throw new Error('Image generation failed')
    } finally {
      controller.signal.removeEventListener('abort', cancelQueued)
      this.active.delete(operationId)
      handle?.markTerminated()
    }
  }

  private async generate(
    session: BasicChatSession,
    run: BasicChatRun,
    provider: BasicChatProvider,
    prompt: ModelMessage[],
    signal: AbortSignal,
    preSteerAnchorId: string = run.user.id,
    settings?: SessionSettings
  ): Promise<void> {
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    let steering: GenerationSteeringConsumer | null | undefined
    // The consumer's synchronous release() fires the durable steer-request
    // clear; finally awaits this exact write.
    let pendingSteerClear: Promise<void> | undefined
    // Main-host work-mode tool loop (flag-gated by the host wiring that supplies
    // executeTool; work mode is read from durable session settings only).
    const mainHostTools = await this.mainHostToolsFor(settings, session.id, session.copilotId)
    const toolLoopEnabled = mainHostTools !== undefined
    const workingDirectories = (settings?.workingDirectories ?? []).filter((directory) => directory.trim().length > 0)
    const approvalMode = resolveCommandApprovalMode(settings ?? {})
    const unattended = settings?.executorJudge?.mode === 'autonomous'
    let tainted = run.tainted === true || run.reply.basicChatRun?.tainted === true
    let pausedTurn = false
    let usedBrowser = false
    let toolSteps = 0
    let recoverySteps = 0
    let stepNumber = 0
    const turnStartedAt = Date.now()
    let idleRetried = false
    try {
      this.scheduler.registerProvider(session.selection.provider, { concurrency: provider.concurrency })
      handle = this.scheduler.enqueue({
        priority: 'interactive',
        providerId: session.selection.provider,
        model: session.selection.modelId,
        sessionKey: session.id,
      })
      signal.addEventListener('abort', cancelQueued, { once: true })
      await handle.whenRunning()
      signal.throwIfAborted()
      // Main-host steering is only available when the durable store exposes the
      // transactional primitives it needs; otherwise the loop behaves exactly
      // as pass 1 (no injection, queued sends wait for the turn to settle).
      const insertMessageAfter = this.store.insertMessageAfter?.bind(this.store)
      const splitGeneratingReply = this.store.splitGeneratingReply?.bind(this.store)
      const setSteerRequested = this.store.setQueuedRequestSteerRequested?.bind(this.store)
      const clearSteerRequests = this.store.clearQueuedSteerRequests?.bind(this.store)
      const initialReplyId = run.reply.id
      if (
        insertMessageAfter &&
        splitGeneratingReply &&
        setSteerRequested &&
        clearSteerRequests
      ) {
        const clearSteerRequestsForSession = () => {
          const write = clearSteerRequests(session.id).catch(this.reportError)
          let tracked: Promise<void>
          tracked = write.finally(() => {
            if (pendingSteerClear === tracked) pendingSteerClear = undefined
          })
          pendingSteerClear = tracked
          return write
        }
        steering = registerBasicChatSteeringConsumer({
          sessionId: session.id,
          store: this.store,
          conversationScope: async () => {
            const source = await this.store.readSessionContextSource({
              sessionId: session.id,
              targetMessageId: initialReplyId,
              includeConversationIds: true,
            })
            return source?.conversationMessageIds ? new Set(source.conversationMessageIds) : null
          },
          persistSteeredMessage: (message, afterMessageId) =>
            insertMessageAfter(session.id, message, afterMessageId),
          setSteerRequested: (entryId, requested) => setSteerRequested(session.id, entryId, requested),
          clearSteerRequests: clearSteerRequestsForSession,
          reportError: this.reportError,
        })
      }
      const callbacks = {
        onFileReceived: () => Promise.reject(new Error('Basic chat does not support generated attachments')),
        // Work Mode runs one provider call per step: add each step's usage and engine
        // timing to the reply's running totals instead of keeping only the last step.
        ...(toolLoopEnabled ? { checkpointStepUsage: true } : {}),
      }
      let requestPrompt = prompt
      // Id of the message the current assistant segment is anchored after when
      // the segment has produced no output yet.
      let steerAnchorId = preSteerAnchorId
      let lastCheckpoint = 0
      let baseParts: MessageContentParts = run.reply.contentParts
      // Mid-run compaction (main host): the renderer path's controller, fed with this
      // loop's transcript, the engine's per-step prompt size and this service's
      // 'generation' compaction. Work Mode/tool loop only, behind the auto-compaction switch.
      const runGlobalSettings = this.readGlobalSettings?.() ?? ({} as Settings)
      const midRunCompaction =
        toolLoopEnabled && isAutoCompactionEnabled(settings, runGlobalSettings)
          ? new MidRunCompactionController({
              budget: this.compactionBudgetFor(session.selection, settings ?? {}, runGlobalSettings),
              getMeasuredTokens: () => {
                const usage = run.reply.usage
                return usage?.lastStepInputTokens
                  ? { stepNumber: usage.lastStepNumber ?? 0, promptTokens: usage.lastStepInputTokens }
                  : undefined
              },
              ...(runGlobalSettings.language ? { language: runGlobalSettings.language } : {}),
              signal,
              getContentParts: () => run.reply.contentParts,
              splitPrefix: async (prefixParts, tailParts) => {
                if (!splitGeneratingReply || signal.aborted) return false
                const { basicChatRun: _basicChatRun, ...segment } = run.reply
                const continuation: Message = {
                  ...createMessage('assistant'),
                  generating: true,
                  contentParts: tailParts,
                  ...(run.reply.model !== undefined ? { model: run.reply.model } : {}),
                  ...(run.reply.modelId !== undefined ? { modelId: run.reply.modelId } : {}),
                  ...(run.reply.usage !== undefined ? { usage: run.reply.usage } : {}),
                  basicChatRun: {
                    id: run.id,
                    commandId: run.commandId,
                    userId: run.user.id,
                    status: run.status,
                    ...(run.tainted || tainted ? { tainted: true } : {}),
                  },
                }
                try {
                  await splitGeneratingReply(session.id, {
                    prefix: { ...segment, generating: false, contentParts: prefixParts, status: [], finishReason: 'compacted' },
                    continuation,
                    afterMessageId: run.reply.id,
                  })
                } catch (error) {
                  this.reportError(error)
                  return false
                }
                run.reply = continuation
                baseParts = tailParts
                lastCheckpoint = 0
                return true
              },
              getTargetMessageId: () => run.reply.id,
              compact: async (request) => {
                // Planning reads persisted ancestry: publish the retained round first.
                await this.store.checkpoint(session.id, run)
                if (signal.aborted) return { status: 'cancelled' }
                this.midRunCompactionProviders.set(session.id, session.selection.provider)
                try {
                  const result = await this.compact({
                    sessionId: session.id,
                    kind: 'generation',
                    targetMessageId: request.targetMessageId,
                    retainedToolCallId: request.retainedToolCallId,
                  })
                  return result.status === 'queued' ? { status: 'skipped', reason: 'busy' } : result
                } finally {
                  this.midRunCompactionProviders.delete(session.id)
                }
              },
              onFailure: (error) => {
                traceStep('[compaction] mid-run failed; keeping the last valid context', {
                  sessionId: session.id,
                  error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
                })
              },
              onInsufficientHeadroom: (info) => {
                traceStep('[compaction] mid-run left the request above its threshold', { sessionId: session.id, ...info })
              },
            })
          : undefined
      /**
       * Ends the current assistant segment at a steering point: the finished segment stays
       * above the steered user messages and a new continuation reply below them carries the run.
       */
      const splitForSteer = async (
        contentParts: MessageContentParts,
        usage: Message['usage'],
        afterMessageId: string
      ): Promise<void> => {
        // A finalized segment is history: it must not keep the run marker,
        // or reads report a stale 'running' run beside the live continuation.
        const { basicChatRun: _basicChatRun, ...segment } = run.reply
        const prefix: Message = {
          ...segment,
          generating: false,
          contentParts,
          status: [],
          finishReason: 'steered',
          usage: usage ?? run.reply.usage,
        }
        const continuation: Message = {
          ...createMessage('assistant'),
          generating: true,
          ...(run.reply.model !== undefined ? { model: run.reply.model } : {}),
          ...(run.reply.modelId !== undefined ? { modelId: run.reply.modelId } : {}),
          ...(run.reply.suppressDesktopAutoRead !== undefined
            ? { suppressDesktopAutoRead: run.reply.suppressDesktopAutoRead }
            : {}),
          basicChatRun: {
            id: run.id,
            commandId: run.commandId,
            userId: run.user.id,
            status: run.status,
            ...(run.tainted || tainted ? { tainted: true } : {}),
          },
        }
        if (!splitGeneratingReply) throw new Error('Steering segment split is unavailable')
        await splitGeneratingReply(session.id, { prefix, continuation, afterMessageId })
        run.reply = continuation
        steering?.admitAnchor(continuation.id)
      }
      for (;;) {
        stepNumber += 1
        // The request about to go out, numbered like the stream processor numbers steps,
        // so the engine's measurement of a step pairs with the transcript it measured.
        const requestNumber = createInitialState(baseParts.length > 0 ? baseParts : undefined).stepIndex
        const sentPrompt = midRunCompaction ? await midRunCompaction.prepareStep(requestPrompt, requestNumber) : requestPrompt
        signal.throwIfAborted()
        const stepStartedAt = Date.now()
        const partsBeforeStep = run.reply.contentParts
        const partTypesSeen = new Set<string>()
        const stepController = new AbortController()
        const forwardAbort = () => stepController.abort(signal.reason)
        if (signal.aborted) stepController.abort(signal.reason)
        else signal.addEventListener('abort', forwardAbort, { once: true })
        const stream = watchStepStream(
          provider.model.chatStream(sentPrompt, {
            sessionId: session.id,
            conversationCacheKey: true,
            signal: stepController.signal,
            agentMode: settings?.agentMode?.value === 'on',
            ...(mainHostTools ? { tools: mainHostTools, maxSteps: 1 } : {}),
          }),
          stepController
        )
        let state = toolLoopEnabled
          ? createInitialState(baseParts.length > 0 ? baseParts : undefined)
          : createInitialState()
        // Carry the run's usage into the new step so totals and t/s accumulate.
        if (toolLoopEnabled && run.reply.usage) state = { ...state, usage: run.reply.usage }
        const stepStart = state.contentParts.length
        let steer:
          | {
              consumed: Message[]
              messages: ModelMessage[] | undefined
              hasOutput: boolean
              contentParts: MessageContentParts
              usage: Message['usage']
            }
          | undefined
        let idleTimedOut: StepIdleTimeout | undefined
        let unsaved = false
        const replyStream = createReplyStream(
          this.approvals?.onReplyStream,
          session.id,
          run.reply.id,
          // One part earlier: a continued step can append to the previous text part.
          Math.max(0, stepStart - 1),
          () => ({ parts: state.contentParts, status: run.reply.status })
        )
        try {
        for await (const part of stream) {
          signal.throwIfAborted()
          partTypesSeen.add(part.type)
          if (part.type === 'error') throw part.error
          if (part.type === 'finish' && part.finishReason === 'error')
            throw new RunSurfaceError('Provider reported a failed response.')
          if (
            part.type !== 'text-start' &&
            part.type !== 'text-delta' &&
            part.type !== 'text-end' &&
            part.type !== 'tool-call' &&
            // finish-step carries the step's prompt size (usage.lastStepInputTokens),
            // which anchors the composer's context badge while a run is still going.
            part.type !== 'finish-step' &&
            // Unparseable/invalid tool calls arrive as tool-error (often with no tool-call);
            // dropping them turned a failed call into a silent "Completed" turn.
            !(part.type === 'tool-error' && toolLoopEnabled) &&
            part.type !== 'reasoning-start' &&
            part.type !== 'reasoning-delta' &&
            part.type !== 'reasoning-end' &&
            // Work mode shows "preparing tool call" progress like the renderer path did.
            !(
              toolLoopEnabled &&
              (part.type === 'tool-input-start' ||
                part.type === 'tool-input-delta' ||
                part.type === 'tool-input-end' ||
                part.type === 'status')
            ) &&
            part.type !== 'finish'
          ) {
            continue
          }
          const result = await processStreamChunk(part, state, callbacks)
          state = result.state
          if (toolLoopEnabled) {
            if (result.statusChunk?.type === 'status') run.reply.status = [result.statusChunk.status] as Message['status']
            else if (result.clearStatus || part.type === 'tool-call' || part.type === 'text-delta') run.reply.status = []
          }
          if (!result.skipUpdate || (toolLoopEnabled && result.statusChunk)) {
            run.reply.contentParts = state.contentParts
            // Each step starts with a fresh state that has no usage yet; keep the
            // previous step's measurement (lastStepInputTokens) until this one lands.
            run.reply.usage = state.usage ?? run.reply.usage
            replyStream.push()
            unsaved = true
            // Every save re-sends the whole reply to the window; keep it modest on long runs.
            if (Date.now() - lastCheckpoint >= CHECKPOINT_INTERVAL_MS) {
              await this.store.checkpoint(session.id, run)
              lastCheckpoint = Date.now()
              unsaved = false
            }
          }
          // Steering boundary: the chunk was fully applied to `state`, the
          // in-memory reply and (when due) the durable checkpoint, and the
          // iterator has not pulled the next chunk yet. Breaking here loses no
          // received content and duplicates none of it. The stream is finished
          // once finishReason is set, so a request arriving then simply waits
          // for turn-end delivery instead of splitting a completed reply.
          // Tool-loop runs steer at step boundaries instead (below), never inside a step's stream.
          if (
            steering &&
            !toolLoopEnabled &&
            state.finishReason === undefined &&
            !signal.aborted &&
            this.steerSignals.delete(session.id)
          ) {
            const hasOutput = state.contentParts.length > 0
            const anchor = hasOutput ? run.reply.id : steerAnchorId
            if (anchor) {
              const base: ModelMessage[] = hasOutput
                ? [
                    ...requestPrompt,
                    {
                      role: 'assistant',
                      content: getMessageText({ ...run.reply, contentParts: state.contentParts }),
                    },
                  ]
                : [...requestPrompt]
              let outcome: Awaited<ReturnType<GenerationSteeringConsumer['inject']>> | undefined
              try {
                outcome = await steering.inject(base, anchor)
              } catch (error) {
                this.reportError(error)
              }
              if (outcome?.consumed.length) {
                steer = {
                  consumed: outcome.consumed,
                  messages: outcome.messages,
                  hasOutput,
                  contentParts: state.contentParts,
                  usage: state.usage,
                }
                break
              }
            }
          }
        }
        // Save what was streamed before the live copy is dropped, so the window
        // does not fall back to a 2s-old row while tools run.
        if (unsaved && !steer && this.approvals?.onReplyStream) await this.store.checkpoint(session.id, run)
        } catch (error) {
          if (!(error instanceof StepIdleTimeout) || signal.aborted) throw error
          idleTimedOut = error
        } finally {
          replyStream.close()
          signal.removeEventListener('abort', forwardAbort)
        }
        if (idleTimedOut)
          traceStep('[step] idle timeout', {
          sessionId: session.id,
          runId: run.id,
          step: stepNumber,
          finishReason: state.finishReason,
          partTypes: [...partTypesSeen].join(','),
          textChars: state.contentParts
            .slice(stepStart)
            .reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0),
          toolCalls: state.contentParts.slice(stepStart).filter((part) => part.type === 'tool-call').length,
          ms: Date.now() - stepStartedAt,
          ...(idleTimedOut ? { idle: idleTimedOut.message } : {}),
        })
        if (idleTimedOut) {
          if (idleRetried) throw new RunSurfaceError('The model stopped responding.')
          idleRetried = true
          run.reply.contentParts = partsBeforeStep
          lastCheckpoint = 0
          continue
        }
        idleRetried = false
        // Persist the step's usage now: the composer's context badge anchors on
        // usage.lastStepInputTokens, and mid-stream saves are throttled.
        if (toolLoopEnabled && state.usage?.lastStepInputTokens !== undefined && !signal.aborted) {
          run.reply.usage = state.usage
          await this.store.checkpoint(session.id, run)
          lastCheckpoint = Date.now()
        }
        if (steer) {
        const lastSteered = steer.consumed[steer.consumed.length - 1]
        if (steer.hasOutput) {
          await splitForSteer(steer.contentParts, steer.usage, lastSteered.id)
        } else {
          // The empty reply row was reparented below the steered messages by the
          // insert-after writes; it stays the continuation segment.
          steering?.admitAnchor(run.reply.id)
        }
        steerAnchorId = lastSteered.id
        if (steer.messages) requestPrompt = steer.messages
        lastCheckpoint = 0
        continue
        }
        // A truncated turn is a failed turn: executing a possibly cut-off tool
        // call or ending with a partial reply would hide the real outcome.
        if (state.finishReason === 'length') throw new RunSurfaceError('Response hit the output limit.')
        if (toolLoopEnabled && mainHostTools && !signal.aborted) {
          const stepParts = state.contentParts.slice(stepStart)
          const stepCalls = stepParts.filter(
            (part): part is Extract<MessageContentParts[number], { type: 'tool-call' }> => part.type === 'tool-call'
          )
          // Calls the SDK already failed (unparseable input, unknown tool) are not executed;
          // their error goes back to the model as the tool result so it can retry.
          const calls = stepCalls.filter((part) => part.state !== 'error')
          if (stepCalls.length > 0) {
            if (calls.length === 0) {
              recoverySteps += 1
              const failed = stepCalls[stepCalls.length - 1]
              traceStep('[step] failed tool call', {
                sessionId: session.id,
                step: stepNumber,
                toolName: failed.toolName,
                error: JSON.stringify(failed.result ?? null).slice(0, 200),
              })
              if (recoverySteps > MAX_TOOL_RECOVERY_STEPS) {
                throw new RunSurfaceError(
                  `The model kept sending invalid tool calls (${failed.toolName}): ${JSON.stringify(failed.result ?? null).slice(0, 300)}`
                )
              }
            } else {
              recoverySteps = 0
            }
            let pausedByTool = false
            for (const call of calls) {
              signal.throwIfAborted()
              const { toolCallId } = call
              const toolName = call.toolName
              const rawArgs = call.args
              const rawRecord =
                rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
                  ? (rawArgs as Record<string, unknown>)
                  : {}
              const patchPart = (patch: Record<string, unknown>) => {
                state.contentParts = state.contentParts.map((part) =>
                  part.type === 'tool-call' && part.toolCallId === toolCallId ? { ...part, ...patch } : part
                ) as MessageContentParts
                run.reply.contentParts = state.contentParts
              }
              const validated = await this.validateMainHostToolArguments(mainHostTools, toolName, rawArgs)
              if (!validated.ok) {
                const result = { error: validated.error }
                await this.recordToolCallOutcome(session.id, run.reply.id, {
                  toolCallId,
                  toolName,
                  args: rawRecord,
                  result,
                  state: 'error',
                })
                patchPart({ state: 'error', result, pauseReason: undefined })
                continue
              }
              const args = validated.value
              const admitted = await this.admitToolCall(
                {
                  sessionId: session.id,
                  runId: run.id,
                  replyMessageId: run.reply.id,
                  toolCallId,
                  toolName,
                  args,
                  ...(typeof call.stepIndex === 'number' ? { stepIndex: call.stepIndex } : {}),
                  ...(tainted ? { tainted: true } : {}),
                  ...(unattended ? { unattended: true } : {}),
                },
                { active: true }
              )
              this.countToolAdmission(run.id, admitted.status)
              if (admitted.status === 'pending') {
                pausedByTool = true
                continue
              }
              if (admitted.status === 'denied') {
                patchPart({ state: 'error', result: admitted.result ?? { error: admitted.reason }, pauseReason: undefined })
                continue
              }
              if (admitted.status !== 'allowed') {
                const result = { error: 'This tool call already has a resolved approval.' }
                await this.recordToolCallOutcome(session.id, run.reply.id, {
                  toolCallId,
                  toolName,
                  args,
                  result,
                  state: 'error',
                })
                patchPart({ state: 'error', result, pauseReason: undefined })
                continue
              }
              const startTime = this.approvalNow()
              patchPart({ state: 'call', args, startTime, result: undefined, pauseReason: undefined, duration: undefined })
              await this.recordToolCallIntent(session.id, run.reply.id, { toolCallId, toolName, args, startTime })
              const bindDirectory = resolveApprovalWorkingDirectory({ args }, settings ?? {})
              if (
                toolName === 'save_memory' ||
                toolName === 'delete_memory' ||
                toolName === 'knowledge_base' ||
                toolName === 'scheduled_tasks' ||
                toolName === BUILT_IN_BROWSER_TOOL_NAME
              ) {
                // Memory, knowledge-base and browser tools run their own execute closures in main.
                const isKnowledgeBase = toolName === 'knowledge_base'
                const isBrowser = toolName === BUILT_IN_BROWSER_TOOL_NAME
                if (isBrowser) usedBrowser = true
                let memoryResult: unknown
                let memorySucceeded = true
                let modelOutputText: string | undefined
                try {
                  const memoryTool = isBrowser
                    ? this.mainHostBrowserTool(session.id, run.id, getMessageText(run.user), 'parse_link' in (mainHostTools ?? {}))
                    : toolName === 'scheduled_tasks'
                      ? this.approvals?.scheduledTasks?.()?.tools[toolName]
                      : isKnowledgeBase
                      ? (await this.approvals?.knowledgeBase?.(session.id))?.tools[toolName]
                      : (await this.approvals?.memory?.(session.copilotId))?.tools[toolName]
                  if (!memoryTool?.execute) {
                    throw new Error(
                      isBrowser
                        ? 'The built-in browser needs the app window open.'
                        : isKnowledgeBase
                          ? 'No knowledge base is attached to this chat.'
                          : 'Memory is unavailable for this chat.'
                    )
                  }
                  memoryResult = await memoryTool.execute(args, { toolCallId, messages: [], abortSignal: signal } as never)
                  if (memoryResult && typeof memoryResult === 'object' && 'error' in memoryResult) memorySucceeded = false
                  // Same model-facing text the renderer's toModelOutput captured onto the part.
                  const formatted = (await memoryTool.toModelOutput?.({ toolCallId, input: args, output: memoryResult } as never)) as
                    | { type?: unknown; value?: unknown }
                    | undefined
                  if (formatted?.type === 'text' && typeof formatted.value === 'string') modelOutputText = formatted.value
                } catch (error) {
                  memorySucceeded = false
                  memoryResult = { error: error instanceof Error ? error.message : String(error) }
                }
                if ((isKnowledgeBase || (isBrowser && args.command !== 'guide')) && memorySucceeded) {
                  // Knowledge-base and page content taints the run, as on the renderer path.
                  tainted = true
                  run.tainted = true
                }
                const memoryDuration = this.approvalNow() - startTime
                await this.recordToolCallOutcome(session.id, run.reply.id, {
                  toolCallId,
                  toolName,
                  args,
                  result: memoryResult,
                  state: memorySucceeded ? 'result' : 'error',
                  startTime,
                  duration: memoryDuration,
                })
                patchPart({
                  state: memorySucceeded ? 'result' : 'error',
                  result: memoryResult,
                  duration: memoryDuration,
                  pauseReason: undefined,
                  ...(modelOutputText !== undefined ? { modelOutputText } : {}),
                })
                continue
              }
              if (toolName === 'run_program') {
                try {
                  const program = await this.executeRunProgramCall(
                    {
                      sessionId: session.id,
                      runId: run.id,
                      replyMessageId: run.reply.id,
                      toolCallId,
                      toolName,
                      args,
                      workingDirectory: bindDirectory,
                      workingDirectories,
                      approvalMode,
                      signal,
                      ...(typeof call.stepIndex === 'number' ? { stepIndex: call.stepIndex } : {}),
                      ...(tainted ? { tainted: true } : {}),
                      ...(unattended ? { unattended: true } : {}),
                    },
                    settings ?? {},
                    tainted,
                    unattended,
                    () => {
                      tainted = true
                      run.tainted = true
                    }
                  )
                  if (program.status === 'paused') {
                    // Nested approval request persisted and projected by the bridge dispatch.
                    pausedByTool = true
                    continue
                  }
                  const programResult = ptcOutcomeModelResult(program.outcome)
                  const failedProgram = program.outcome.status === 'error'
                  if (program.outcome.status === 'cancelled') {
                    programResult.error = USER_CANCELED_ERROR
                  }
                  const duration = this.approvalNow() - startTime
                  await this.recordToolCallOutcome(session.id, run.reply.id, {
                    toolCallId,
                    toolName,
                    args,
                    result: programResult,
                    state: failedProgram ? 'error' : 'result',
                    startTime,
                    duration,
                  })
                  patchPart({
                    state: failedProgram ? 'error' : 'result',
                    result: programResult,
                    duration,
                    pauseReason: undefined,
                  })
                } catch (error) {
                  const errorResult = { error: error instanceof Error ? error.message : String(error) }
                  const duration = this.approvalNow() - startTime
                  await this.recordToolCallOutcome(session.id, run.reply.id, {
                    toolCallId,
                    toolName,
                    args,
                    result: errorResult,
                    state: 'error',
                    startTime,
                    duration,
                  })
                  patchPart({ state: 'error', result: errorResult, duration, pauseReason: undefined })
                }
                // Stop ends the turn here: no later call in this step and no next step.
                signal.throwIfAborted()
                continue
              }
              let result: unknown
              let succeeded = true
              try {
                if (!this.approvals?.executeTool) throw new Error('Tool execution is unavailable.')
                result = await this.approvals.executeTool({
                  sessionId: session.id,
                  runId: run.id,
                  replyMessageId: run.reply.id,
                  toolCallId,
                  toolName,
                  args,
                  workingDirectory: bindDirectory,
                  workingDirectories,
                  approvalMode,
                  signal,
                })
              } catch (error) {
                succeeded = false
                result = { error: error instanceof Error ? error.message : String(error) }
              }
              const duration = this.approvalNow() - startTime
              await this.recordToolCallOutcome(session.id, run.reply.id, {
                toolCallId,
                toolName,
                args,
                result,
                state: succeeded ? 'result' : 'error',
                startTime,
                duration,
              })
              patchPart({ state: succeeded ? 'result' : 'error', result, duration, pauseReason: undefined })
              if (
                succeeded &&
                ((toolName !== 'run_command' &&
                  ((MAIN_HOST_FILE_READ_TOOLS as readonly string[]).includes(toolName) ||
                    (MAIN_HOST_NETWORK_READ_TOOLS as readonly string[]).includes(toolName) ||
                    (MAIN_HOST_SKILL_READ_TOOLS as readonly string[]).includes(toolName) ||
                    (MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS as readonly string[]).includes(toolName))) ||
                  (isMcpToolName(toolName) && mcpResultSucceeded(result)))
              ) {
                tainted = true
                run.tainted = true
              }
              // Stop ends the turn here: no later call in this step and no next step.
              signal.throwIfAborted()
            }
            if (pausedByTool) {
              pausedTurn = true
              run.status = 'waiting'
              break
            }
            requestPrompt = [...requestPrompt, ...this.mainHostStepMessages(state.contentParts.slice(stepStart))]
            baseParts = state.contentParts
            toolSteps += 1
            // Steering point: the step's tool results are in, the next model call has not gone out.
            // Steered messages join the conversation here and the reply continues below them.
            if (steering && !signal.aborted && this.steerSignals.delete(session.id)) {
              let outcome: Awaited<ReturnType<GenerationSteeringConsumer['inject']>> | undefined
              try {
                outcome = await steering.inject(requestPrompt, run.reply.id)
              } catch (error) {
                this.reportError(error)
              }
              if (outcome?.consumed.length) {
                const lastSteered = outcome.consumed[outcome.consumed.length - 1]
                run.reply.contentParts = state.contentParts
                await splitForSteer(state.contentParts, state.usage, lastSteered.id)
                steerAnchorId = lastSteered.id
                if (outcome.messages) requestPrompt = outcome.messages
                baseParts = run.reply.contentParts
              }
            }
            if (toolSteps >= MAIN_HOST_MAX_TOOL_STEPS) {
              // Never end a capped turn as a silent "Completed": say why it stopped.
              throw new RunSurfaceError(
                `Stopped after ${MAIN_HOST_MAX_TOOL_STEPS} tool steps in one turn. Send "continue" to keep going.`
              )
            }
            lastCheckpoint = 0
            continue
          }
        }
        // The model said it was calling a tool but no call came through: ask it to call again
        // instead of ending the turn as if it had answered.
        if (toolLoopEnabled && state.finishReason === 'tool-calls' && !signal.aborted) {
          recoverySteps += 1
          traceStep('[step] tool-calls finish without a call', { sessionId: session.id, step: stepNumber })
          if (recoverySteps > MAX_TOOL_RECOVERY_STEPS) {
            throw new RunSurfaceError('The model ended its step for a tool call that never arrived.')
          }
          requestPrompt = [
            ...requestPrompt,
            ...this.mainHostStepMessages(state.contentParts.slice(stepStart)),
            { role: 'user', content: 'Your tool call was not received. Send the tool call again.' } as ModelMessage,
          ]
          baseParts = state.contentParts
          lastCheckpoint = 0
          continue
        }
        // A step with no text and no tool call is a silent model ending, not a finished answer.
        const produced = state.contentParts.slice(stepStart)
        if (!produced.some((part) => (part.type === 'text' && part.text.trim().length > 0) || part.type === 'tool-call')) {
          throw new RunSurfaceError('The model returned an empty response.')
        }
        break
      }
      signal.throwIfAborted()
      if (!pausedTurn) run.status = 'completed'
      traceStep(pausedTurn ? '[turn] paused' : '[turn] completed', {
        sessionId: session.id,
        runId: run.id,
        steps: stepNumber,
        ms: Date.now() - turnStartedAt,
      })
    } catch (error) {
      run.status = signal.aborted ? 'canceled' : 'failed'
      traceStep(signal.aborted ? '[turn] canceled' : '[turn] failed', {
        sessionId: session.id,
        runId: run.id,
        steps: stepNumber,
        ms: Date.now() - turnStartedAt,
        aborted: signal.aborted,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      })
      if (!signal.aborted) {
        run.reply.error = error instanceof RunSurfaceError ? error.message : 'Chat generation failed'
        this.reportError(error)
      }
    } finally {
      signal.removeEventListener('abort', cancelQueued)
      if (steering) {
        steering.release()
        // Release is synchronous on the port; await the durable clear it just
        // fired so pending steer flags cannot linger past the turn that owned them.
        await pendingSteerClear
      }
      this.steerSignals.delete(session.id)
      // A finished run releases its browser tabs' origin scope, so a later run can script them.
      if (!pausedTurn && (usedBrowser || run.reply.contentParts?.some((part) => part.type === 'tool-call' && part.toolName === BUILT_IN_BROWSER_TOOL_NAME))) {
        this.approvals?.browser?.(session.id)?.endRun(run.id)
      }
      if (!pausedTurn) {
        run.reply.generating = false
        if (run.reply.status?.length) run.reply.status = []
        try {
          await this.store.checkpoint(session.id, run)
        } finally {
          handle?.markTerminated()
        }
      } else {
        // The paused projection was already persisted by the admission request;
        // the in-memory run must not overwrite it.
        handle?.markTerminated()
      }
      // The settled session may owe queued compressions; drain them here so a
      // reply never starts mid-summary and a summary never covers a half-written reply.
      await this.drainQueuedCompactions(session.id)
      // Queued sends wait for exactly this moment: the turn that made the session
      // busy has settled, so the head of the durable queue can be delivered.
      this.scheduleDrain(session.id)
      // A settled main-host reply may qualify for automatic Judge review.
      if (!pausedTurn && run.status === 'completed') {
        void this.maybeAutoReviewAfterTurn(session.id, settings ?? {})
      }
    }
  }
}
