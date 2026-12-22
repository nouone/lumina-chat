import type { BasicChatApprovalDecision, BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatJudgeReview } from '@shared/basic-chat-judge'
import type { CompactionServiceResult } from '@chatbox/core/application/context'
import type {
  SessionContextRequest,
  SessionContextSource,
  SessionGenerationControl,
  SessionGenerationControlRequest,
  SessionTranscriptPage,
  SessionTranscriptRequest,
} from '@chatbox/core/ports'
import type { SessionCompactionOperation } from '@chatbox/core/ports/session-structure-command'
import type { SessionHeaderRead } from '@chatbox/core/ports/session-row-repository'
import type { BasicChatQueueEntry, CompactionQueueEntry } from '@chatbox/core/domain/settings/settings-schema'
import { z } from 'zod'
import type { Message, SessionFolder, SessionMetaPage, SessionSettings } from './types'

export const BASIC_CHAT_RUNS = {
  create: 'basic-chat:create',
  send: 'basic-chat:send',
  requestSteer: 'basic-chat:request-steer',
  read: 'basic-chat:read',
  cancel: 'basic-chat:cancel',
  auxiliary: 'basic-chat:auxiliary',
  imagePaint: 'basic-chat:image-paint',
  compact: 'basic-chat:compact',
  readQueue: 'basic-chat:read-queue',
  removeQueued: 'basic-chat:remove-queued',
  updateQueued: 'basic-chat:update-queued',
  clearQueued: 'basic-chat:clear-queued',
  resumeQueue: 'basic-chat:resume-queue',
  migrateQueue: 'basic-chat:migrate-queue',
  cancelSession: 'basic-chat:cancel-session',
  readApprovals: 'basic-chat:read-approvals',
  answerApproval: 'basic-chat:answer-approval',
  judgeStart: 'basic-chat:judge-start',
  judgeAnswer: 'basic-chat:judge-answer',
  judgeRead: 'basic-chat:judge-read',
} as const

/** Answering a persisted approval carries only the request identity and the decision. */
export interface BasicChatApprovalAnswerCommand {
  sessionId: string
  requestId: string
  decision: BasicChatApprovalDecision
}

export type BasicChatApprovalAnswerOutcome =
  | { status: 'approved'; request: BasicChatApprovalRequest; result?: unknown; error?: string }
  | { status: 'denied'; request: BasicChatApprovalRequest; reason?: string }
  | { status: 'expired'; request: BasicChatApprovalRequest }
  | { status: 'conflict'; request: BasicChatApprovalRequest }

/** Push channel: a persisted approval request was created or resolved. */
export const basicChatApprovalMirror = 'basic-chat:approval-mirror'

/** Push channel: a Judge review record was created or updated. */
export const basicChatJudgeMirror = 'basic-chat:judge-mirror'

export interface BasicChatApprovalMirrorEvent {
  sessionId: string
  request: BasicChatApprovalRequest
}

export interface BasicChatSelection {
  provider: string
  modelId: string
}

export interface BasicChatCommand {
  sessionId: string
  commandId: string
  text: string
  suppressDesktopAutoRead?: boolean
  /** Voice send: the user message is flagged voiceInput and the answer-style reminder rides the prompt. */
  voice?: boolean
  /** Image send: base64 image bytes and mime type carried onto the user message and the model prompt. */
  image?: { data: string; mime: string }
}

export interface BasicChatSteerCommand {
  sessionId: string
  /** The queued message entry to consume mid-generation (its queue entry id). */
  entryId: string
}

export interface BasicChatRun {
  id: string
  commandId: string
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'canceled' | 'interrupted'
  user: Message
  reply: Message
  /** A successful MCP tool result tainted this run; persisted in run state. */
  tainted?: boolean
}

export interface BasicChatSession {
  id: string
  selection: BasicChatSelection
  folderId?: string
  /** Copilot this session was started from, when any; drives its memory defaults. */
  copilotId?: string
  runs: BasicChatRun[]
  compaction?: BasicChatCompactionRun
}

export type BasicChatAuxiliaryPurpose = 'autoTitle' | 'summary' | 'commandAssessment' | 'ocr'

/** Portable content part for an auxiliary prompt: text, or image data for OCR. */
export type BasicChatAuxiliaryContentPart = { type: 'text'; text: string } | { type: 'image'; image: string }

export interface BasicChatAuxiliaryTool {
  name: string
  description?: string
  /** Portable JSON schema; the host validates model input against it. */
  inputSchema: Record<string, unknown>
}

/** A credential-bearing auxiliary model call (title, summary, command assessment). */
export interface BasicChatAuxiliaryCommand {
  /** Stable per-operation identity; when absent the host mints one. Cancel uses it. */
  operationId?: string
  purpose: BasicChatAuxiliaryPurpose
  sessionId?: string
  /** Explicit provider/model selection; when absent the host resolves its default. */
  selection?: BasicChatSelection
  messages: { role: 'system' | 'user' | 'assistant'; content: string | BasicChatAuxiliaryContentPart[] }[]
  tools?: BasicChatAuxiliaryTool[]
  maxSteps?: number
}

export interface BasicChatAuxiliaryResult {
  id: string
  text: string
  toolCalls: { toolName: string; args: unknown }[]
  /** Reported usage when the provider returned it; otherwise the charge stays at the reservation. */
  usage?: Message['usage']
}

/** A compaction request admitted by the desktop host. */
export interface BasicChatCompactionCommand {
  sessionId: string
  /** Stable per-request identity; reused as the queued entry id when the session is busy. */
  commandId?: string
  kind: 'automatic' | 'manual' | 'generation'
  /** The caller retains ownership of busy requests in its existing queue. */
  deferIfBusy?: boolean
  /** Summary prompt; absent means the configured default. */
  prompt?: string
  /** Force the summary even below the threshold (automatic only). */
  force?: boolean
  /** Draft text the automatic pre-send check should count. */
  pendingText?: string
  /** Generation-time compaction: the generating reply it summarizes toward. */
  targetMessageId?: string
  /** Generation-time compaction: the retained tool call anchoring the boundary. */
  retainedToolCallId?: string
  /** Conversation binding, same meaning as on a queued message. */
  conversationAnchorId?: string
}

// The latest attempt belongs to the session, including manual runs with no reply.
export const BasicChatCompactionRunSchema = z.object({
  id: z.string(),
  status: z.enum(['idle', 'running', 'completed', 'failed']),
  updatedAt: z.number(),
  streamingText: z.string(),
  error: z.string().nullable(),
  retryPrompt: z.string().optional(),
  summaryMessageId: z.string().nullable(),
})
export type BasicChatCompactionRun = z.infer<typeof BasicChatCompactionRunSchema>

export const basicChatCompactionMirror = 'basic-chat:compaction-mirror'
export interface BasicChatCompactionMirrorEvent {
  sessionId: string
  compaction: BasicChatCompactionRun
}

export type BasicChatCompactionResult =
  | CompactionServiceResult
  | { status: 'queued'; entryId: string }

/**
 * A send's admission outcome. A send to a busy session is accepted into the
 * session's durable queue instead of being rejected, mirroring the compaction
 * command's queued variant.
 */
export type BasicChatSendResult = BasicChatRun | { status: 'queued'; entryId: string }

/** How many accepted-while-busy requests one session may hold. */
export const MAX_QUEUED_BASIC_CHAT_REQUESTS = 20

export type { BasicChatQueueEntry }

/** One renderer-persisted queue entry handed to the main host at cutover. */
export interface BasicChatQueueMigrationMessageItem {
  kind: 'message'
  id: string
  createdAt: number
  message: Message
  conversationAnchorId?: string
  inFlight?: boolean
  steerRequested?: boolean
}

export interface BasicChatQueueMigrationCompactionItem {
  kind: 'compaction'
  id: string
  createdAt: number
  prompt?: string
  force?: boolean
  conversationAnchorId?: string
  inFlight?: boolean
}

export type BasicChatQueueMigrationItem = BasicChatQueueMigrationMessageItem | BasicChatQueueMigrationCompactionItem

export interface BasicChatQueueMigrationCommand {
  sessionId: string
  items: BasicChatQueueMigrationItem[]
}

export interface BasicChatQueueMigrationDroppedItem {
  id: string
  reason: string
}

export interface BasicChatQueueMigrationResult {
  sessionId: string
  migrated: string[]
  dropped: BasicChatQueueMigrationDroppedItem[]
}

/** Why a session's durable queue stopped draining (mirrors the renderer's reasons). */
export type BasicChatQueuePausedReason = 'stopped' | 'error' | 'agent-mode-suggested' | 'conversation-changed'

/** The projected client-visible queue snapshot for one session. */
export interface BasicChatQueueState {
  entries: BasicChatQueueEntry[]
  pausedReason?: BasicChatQueuePausedReason
}

export interface BasicChatQueueEntryCommand {
  sessionId: string
  entryId: string
}

export interface BasicChatUpdateQueuedCommand extends BasicChatQueueEntryCommand {
  text: string
}

/** Run-ledger-shaped meter categories for one main-host inference charge. */
export type BasicChatInferenceMeter = 'priced' | 'unmetered' | 'local' | 'subscription' | 'unknown'

/** Run-ledger-shaped reservation for one main-host inference charge (today: the compaction summary). */
export interface BasicChatInferenceReservation {
  reserveInference(
    key: string,
    requestId: string,
    estimate: { tokens: number; costMicros?: number },
    meter: BasicChatInferenceMeter
  ): Promise<{ allowed: boolean; reason?: string }>
  reconcileInference(key: string, requestId: string, usage: { tokens?: number; costMicros?: number }): Promise<void>
}

/** A credential-bearing image paint request admitted by the desktop host. */
export interface BasicChatImagePaintCommand {
  /** Stable per-operation identity; when absent the host mints one. Cancel uses it. */
  operationId?: string
  /** Explicit provider/model selection for the image paint. */
  selection: BasicChatSelection
  prompt: string
  /** Portable reference-image data admitted by the caller (data URLs). */
  referenceImages?: string[]
  num: number
  aspectRatio?: string
}

export interface BasicChatImagePaintResult {
  id: string
  images: string[]
}

export const basicChatImagePaintProgress = 'basic-chat:image-paint-progress'

/** Push channel: main-host tool progress (run_program bridged operations). */
export const basicChatToolProgress = 'basic-chat:tool-progress'

export interface BasicChatToolProgressEvent {
  sessionId: string
  toolCallId: string
  progress: { operations: number; lastTool: string; startedAt: number }
}

/** Push channel: the in-progress reply while a model step streams. Display only, never persisted. */
export const basicChatReplyStream = 'basic-chat:reply-stream'
/** The window reports which chat it shows; live reply pushes go only to that chat. */
export const basicChatVisibleSession = 'basic-chat:visible-session'
/** The window reports each chat's attached knowledge base ({ [sessionId]: { id, name } }) for the main-host knowledge_base tool. */
export const basicChatKnowledgeBases = 'basic-chat:knowledge-bases'

export type BasicChatReplyStreamEvent =
  | {
      sessionId: string
      messageId: string
      done?: false
      /** Index in contentParts where `parts` begins; earlier parts come from the stored row. */
      from: number
      parts: import('./types').Message['contentParts']
      status?: import('./types').Message['status']
    }
  | { sessionId: string; messageId: string; done: true }

/** Push channel: main-host run state mirrored into the renderer's RunLedger. */
export const basicChatRunMirror = 'basic-chat:run-mirror'

export interface BasicChatRunToolCounts {
  admitted: number
  denied: number
  approvalRequired: number
}

/**
 * A main-host run's admission and terminal state, mirrored so the renderer's
 * tool-admission gate (RunLedger) recognises host-driven turns as tracked runs.
 */
export interface BasicChatRunMirrorEvent {
  sessionId: string
  userMessageId: string
  replyId: string
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'canceled' | 'interrupted'
  /** Set on the 'running' event so run history shows the model. */
  provider?: string
  model?: string
  /** Cumulative tool-admission counts for this run, sent with status changes (not per call). */
  toolCounts?: BasicChatRunToolCounts
}

/** One in-flight paint image forwarded to the initiating window during an operation. */
export interface BasicChatImagePaintProgressEvent {
  operationId: string
  image: string
}

export interface BasicChatRead {
  session: BasicChatSession
  revision: number | null
  messages: Message[]
  /** Authoritative session settings (working directories, frozen snapshot, provider options). */
  settings: SessionSettings
}

export interface BasicChatStorage {
  create(session: BasicChatSession): Promise<void>
  read(sessionId: string): Promise<BasicChatRead | undefined>
  admit(sessionId: string, run: BasicChatRun, revision: number | null): Promise<void>
  checkpoint(sessionId: string, run: BasicChatRun): Promise<void>
  /**
   * Fenced settings patch for prompt-preparation persistence (frozen snapshot).
   * Resolves false when the session revision moved since the read, so a late
   * write never clobbers a newer session state.
   */
  updateSessionSettings?(sessionId: string, patch: Partial<SessionSettings>, revision: number | null): Promise<boolean>
  /** Compaction reads over the durable session rows. */
  readSessionHeader(sessionId: string): Promise<SessionHeaderRead | null>
  readSessionContextSource(request: SessionContextRequest): Promise<SessionContextSource | null>
  checkpointCompaction(sessionId: string, run: BasicChatCompactionRun): Promise<void>
  /** Durable compaction commit: summary message, compaction points and boundary. */
  commitCompaction(
    sessionId: string,
    operation: SessionCompactionOperation
  ): Promise<{ applied: boolean; revision: number }>
  /** Durable queue for compaction requests accepted while the session was busy. */
  queueCompaction(sessionId: string, entry: CompactionQueueEntry): Promise<void>
  readQueuedCompactions(sessionId: string): Promise<CompactionQueueEntry[]>
  removeQueuedCompaction(sessionId: string, entryId: string): Promise<void>
  /**
   * The unified accepted-while-busy queue: queued sends and compaction requests
   * share one durable, ordered per-session queue.
   */
  queueRequest(sessionId: string, entry: BasicChatQueueEntry): Promise<void>
  /** Appends several entries in one header write, so a failed migration writes none of them. */
  queueRequests?(sessionId: string, entries: BasicChatQueueEntry[]): Promise<void>
  readQueuedRequests(sessionId: string): Promise<BasicChatQueueEntry[]>
  removeQueuedRequest(sessionId: string, entryId: string): Promise<void>
  /** Replaces one queued entry in place (edit-in-place keeps its queue position). */
  replaceQueuedRequest?(sessionId: string, entry: BasicChatQueueEntry): Promise<void>
  /**
   * Sets the crash-safety marker on one queued item. The item stays durable
   * while its delivery is in progress, so a crash before delivery is confirmed
   * retries the item instead of losing it.
   */
  markQueuedRequestInFlight(sessionId: string, entryId: string, inFlight: boolean): Promise<void>
  /**
   * Sets or clears the user's explicit mid-stream steer request on one queued
   * message. Absent on hosts that do not support steering; its presence is
   * what enables the main-host steering consumer.
   */
  setQueuedRequestSteerRequested?(sessionId: string, entryId: string, requested: boolean): Promise<void>
  /**
   * Clears unconsumed steer requests when the generation they targeted ends.
   * Consumed (in-flight) items keep their state; they were already removed on
   * success or released on failure.
   */
  clearQueuedSteerRequests?(sessionId: string): Promise<void>
  /**
   * Durably inserts a steered user message after its anchor. Fails closed when
   * the anchor is missing or outside the active path.
   */
  insertMessageAfter?(sessionId: string, message: Message, afterMessageId: string): Promise<void>
  /**
   * Atomically finalizes the streaming reply as `prefix` and inserts the
   * `continuation` assistant segment after `afterMessageId`, preserving true
   * causal order across a mid-stream steer.
   */
  splitGeneratingReply?(
    sessionId: string,
    split: { prefix: Message; continuation: Message; afterMessageId: string }
  ): Promise<void>
  /** Sessions whose durable queue still holds accepted-while-busy requests. */
  readQueuedSessionIds(): Promise<string[]>
  /** Durable approval requests stored beside the queue. */
  readApprovalRequests?(sessionId: string): Promise<BasicChatApprovalRequest[]>
  /** Appends one request; resolves false when the requestId already exists. */
  createApprovalRequest?(sessionId: string, request: BasicChatApprovalRequest): Promise<boolean>
  /**
   * Conditional update of one stored request under the session's header write.
   * The updater runs against the current record and returns undefined to leave
   * it unchanged, so a pending -> resolved transition can apply only once.
   */
  updateApprovalRequest?(
    sessionId: string,
    requestId: string,
    update: (request: BasicChatApprovalRequest) => BasicChatApprovalRequest | undefined
  ): Promise<{ applied: boolean; request?: BasicChatApprovalRequest }>
  /** Writes a message projection (paused tool part, result or refusal). */
  updateMessage?(sessionId: string, messageId: string, updater: (message: Message | undefined) => Message): Promise<void>
  /** Sessions whose durable settings carry approval requests. */
  readApprovalSessionIds?(): Promise<string[]>
  /** Durable Judge review records stored beside the queue/approval requests. */
  readJudgeReviews?(sessionId: string): Promise<BasicChatJudgeReview[]>
  /** Appends one review; resolves false when the reviewId already exists. */
  createJudgeReview?(sessionId: string, review: BasicChatJudgeReview): Promise<boolean>
  /** Conditional update of one stored review under the session header write. */
  updateJudgeReview?(
    sessionId: string,
    reviewId: string,
    update: (review: BasicChatJudgeReview) => BasicChatJudgeReview | undefined
  ): Promise<{ applied: boolean; review?: BasicChatJudgeReview }>
  /** Sessions whose durable settings carry Judge review records. */
  readJudgeSessionIds?(): Promise<string[]>
  /** Every durable chat session id; restart reconciliation scans interrupted tool calls. */
  readSessionIds?(): Promise<string[]>
  /** Session list page over durable metadata (main-side client list). */
  listSessionsMetaPage?(cursor: number, limit?: number): Promise<SessionMetaPage>
  /** Durable folder definitions for the session list. */
  listSessionFolders?(): Promise<SessionFolder[]>
  /** Transcript window read over the durable rows (main-side client history). */
  readSessionTranscriptWindow?(request: SessionTranscriptRequest): Promise<SessionTranscriptPage | null>
  /** Durable generation control (busy / paused projection for main-side reads). */
  readSessionGenerationControl?(
    request: SessionGenerationControlRequest
  ): Promise<SessionGenerationControl | null>
}

export const basicChatStorageArgument = '--lumina-basic-chat-storage'
export const basicChatStorageRequest = 'basic-chat-storage:request'
export const basicChatStorageResponse = 'basic-chat-storage:response'
export const basicChatStorageReady = 'basic-chat-storage:ready'

export type BasicChatStorageRequest = { type: 'inventory' } | { type: 'read'; sessionId: string }
