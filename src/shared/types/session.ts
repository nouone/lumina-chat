import type { JSONValue, ProviderMetadata } from 'ai'
import { z } from 'zod'
import { BasicChatCompactionRunSchema } from '../basic-chat-runs'
import { SessionSettingsSchema } from '../types/settings'
import { MemoryToolContextSchema, SessionPromptContextSnapshotSchema } from './agent-persona'
import { ModelProviderEnum } from './provider'

// Re-export for backward compatibility
export { ModelProviderEnum } from './provider'

// Token cache key schema
export const TokenCacheKeySchema = z.enum(['default', 'deepseek', 'default_preview', 'deepseek_preview'])
export type TokenCacheKey = z.infer<typeof TokenCacheKeySchema>

// Export the enum values directly for easy access
export const TOKEN_CACHE_KEYS = TokenCacheKeySchema.enum

// Token count map schema - use passthrough to allow any string keys for backward compatibility
export const TokenCountMapSchema = z.record(z.string(), z.number())

export type TokenCountMap = z.infer<typeof TokenCountMapSchema>

// Token calculated at schema - timestamp for each tokenizer type
export const TokenCalculatedAtSchema = z
  .object({
    default: z.number().optional(),
    deepseek: z.number().optional(),
    default_preview: z.number().optional(),
    deepseek_preview: z.number().optional(),
  })
  .optional()

export type TokenCalculatedAt = z.infer<typeof TokenCalculatedAtSchema>

// Marks tokenizer entries whose count is a sampling fallback rather than an
// exact encode (e.g. the tokenizer worker was unavailable). Absent for exact
// entries and for historical data, which is always exact.
export const TokenCountApproximateSchema = z
  .object({
    default: z.boolean().optional(),
    deepseek: z.boolean().optional(),
    default_preview: z.boolean().optional(),
    deepseek_preview: z.boolean().optional(),
  })
  .optional()

export type TokenCountApproximate = z.infer<typeof TokenCountApproximateSchema>

// Search result schemas
export const SearchResultItemSchema = z.object({
  title: z.string(),
  link: z.string(),
  snippet: z.string(),
})

export const SearchResultSchema = z.object({
  items: z.array(SearchResultItemSchema),
})

// Message file schemas
export const MessageFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  fileType: z.string(),
  parserType: z.string().optional(),
  url: z.string().optional(),
  storageKey: z.string().optional(),
  localPath: z.string().optional(),
  rawStorageKey: z.string().optional(),
  chatboxAIFileUUID: z.string().optional(),
  ragMode: z.enum(['inline', 'session-retrieval']).optional(),
  sessionAttachmentId: z.number().optional(),
  sessionAttachmentAvailability: z.enum(['allowed', 'blocked']).optional(),
  sessionAttachmentIndexStatus: z.enum(['pending', 'indexing', 'ready', 'failed']).optional(),
  sessionAttachmentBlockedReason: z.string().optional(),
  sessionAttachmentWarningReason: z.string().optional(),
  sessionAttachmentStatus: z.enum(['pending', 'indexing', 'ready', 'failed']).optional(),
  sessionAttachmentChunkCount: z.number().optional(),
  sessionAttachmentIndexingStage: z.enum(['queued', 'chunking', 'embedding', 'finalizing', 'ready']).optional(),
  sessionAttachmentTotalChunks: z.number().optional(),
  sessionAttachmentEmbeddedChunks: z.number().optional(),
  tokenCountMap: TokenCountMapSchema.optional().catch(undefined),
  tokenCalculatedAt: TokenCalculatedAtSchema,
  lineCount: z.number().optional(),
  byteLength: z.number().optional(),
})

export const MessageLinkSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  storageKey: z.string().optional(),
  chatboxAILinkUUID: z.string().optional(),
  tokenCountMap: TokenCountMapSchema.optional(),
  tokenCalculatedAt: TokenCalculatedAtSchema,
  lineCount: z.number().optional(),
  byteLength: z.number().optional(),
})

export const MessagePictureSchema = z.object({
  url: z.string().optional(),
  storageKey: z.string().optional(),
  loading: z.boolean().optional(),
})

export const MessageRoleEnum = {
  System: 'system',
  User: 'user',
  Assistant: 'assistant',
  Tool: 'tool',
} as const

export type MessageRole = (typeof MessageRoleEnum)[keyof typeof MessageRoleEnum]

// Mirrors the AI SDK `ProviderMetadata` shape (provider → key → JSONValue). The inner
// `.optional()` is required for assignability to `z.ZodType<ProviderMetadata>` because the
// SDK's JSONObject values admit `undefined`.
const MessageProviderMetadataSchema: z.ZodType<ProviderMetadata> = z.record(
  z.string(),
  z.record(z.string(), z.custom<JSONValue>().optional())
)

// Message content part schemas
export const MessageTextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
  /** Provider metadata required to replay signed text, including Gemini thought signatures. */
  providerMetadata: MessageProviderMetadataSchema.optional(),
  /** Provider step that emitted this assistant part; absent on user and legacy parts. */
  stepIndex: z.number().optional().catch(undefined),
  /**
   * The part exists only to keep the provider's block structure intact for
   * request replay (e.g. an empty Anthropic text block between thinking
   * blocks). Never rendered, exported, or counted as a work step.
   */
  protocolOnly: z.literal(true).optional(),
})

export const MessageImagePartSchema = z.object({
  type: z.literal('image'),
  /** Empty for remote pictures migrated from legacy `pictures`, which carry only `url`. */
  storageKey: z.string().catch(''),
  url: z.string().optional(),
  /** Provider step that emitted this assistant part; absent on user and legacy parts. */
  stepIndex: z.number().optional().catch(undefined),
  ocrResult: z.string().optional(),
})

export const MessageInfoPartSchema = z.object({
  type: z.literal('info'),
  text: z.string(),
  values: z.record(z.string(), z.unknown()).optional(),
})

export const MessageAgentModeSuggestionPartSchema = z.object({
  type: z.literal('agent-mode-suggestion'),
  reason: z.string().optional(),
})

export const MessageReasoningPartSchema = z.object({
  type: z.literal('reasoning'),
  text: z.string(),
  /** Provider step that emitted this assistant part; absent on user and legacy parts. */
  stepIndex: z.number().optional().catch(undefined),
  /**
   * Replay-critical provider metadata (whitelisted in
   * `models/provider-part-metadata.ts`), e.g. Anthropic thinking signatures and
   * redacted thinking payloads required to resume a paused tool-use turn.
   */
  providerMetadata: MessageProviderMetadataSchema.optional(),
  /**
   * The part carries only protocol replay data and no visible reasoning text
   * (e.g. Anthropic `redacted_thinking`, or a signed empty thinking block).
   * Never rendered, exported, or counted as a work step.
   */
  protocolOnly: z.literal(true).optional(),
  startTime: z.number().optional(),
  duration: z.number().optional(),
})

export const ImageGenerationApprovalDetailsSchema = z.object({
  referenceImages: z.array(z.string()).optional(),
  type: z.literal('image_generation'),
  provider: z.string(),
  modelId: z.string(),
  prompt: z.string(),
  count: z.number(),
  aspectRatio: z.string().optional(),
  style: z.enum(['vivid', 'natural']).optional(),
  billing: z.enum(['chatbox_quota', 'provider']),
  imageQuota: z
    .object({
      remaining: z.number(),
      total: z.number(),
    })
    .optional(),
  computePointsRemainingRatio: z.number().optional(),
  // Backward compatibility for approvals persisted by early virtual-CLI builds.
  computePointsRemaining: z.number().optional(),
})

/** Binds an approved built-in browser upload to the files the user reviewed. */
export const BrowserUploadApprovalDetailsSchema = z.object({
  type: z.literal('browser_upload'),
  /** Identity of the approved files: canonical paths, sizes and modification times. */
  version: z.string(),
})

export const AppActionApprovalDetailsSchema = z.discriminatedUnion('type', [
  ImageGenerationApprovalDetailsSchema,
  BrowserUploadApprovalDetailsSchema,
  z.object({ type: z.literal('browser_script'), runId: z.string(), pageOrigin: z.string(), userOrigins: z.array(z.string()).max(32) }),
])

/**
 * Line counts for a pending file mutation. `mode` tells the UI whether to show
 * an edit delta (`+N -M`) or the number of lines in a whole-file write.
 */
export const FileMutationApprovalStatsSchema = z.object({
  mode: z.enum(['write', 'edit']).catch('edit'),
  /** Number of search-and-replace edits in the call; absent for a whole-file write. */
  edits: z.number().optional(),
  addedLines: z.number(),
  removedLines: z.number(),
  approximate: z.boolean().optional(),
})

export const MessageToolCallPartSchema = z.object({
  type: z.literal('tool-call'),
  state: z.enum(['call', 'result', 'error', 'paused']),
  toolCallId: z.string(),
  toolName: z.string(),
  args: z.unknown().optional(),
  memoryToolContext: MemoryToolContextSchema.optional().catch(undefined),
  providerMetadata: MessageProviderMetadataSchema.optional().catch(undefined),
  resultProviderMetadata: MessageProviderMetadataSchema.optional().catch(undefined),
  providerExecuted: z.boolean().optional(),
  /**
   * Generation step this call was emitted in. Tool calls sharing a stepIndex are one
   * provider-level parallel batch (Gemini 3 signs only the first functionCall of a batch).
   */
  stepIndex: z.number().optional().catch(undefined),
  result: z.unknown().optional(),
  /** Timestamp (ms) when this tool call started executing. */
  startTime: z.number().optional(),
  /** How long (ms) this tool call took from start to result/error. */
  duration: z.number().optional(),
  pauseReason: z
    .discriminatedUnion('type', [
      z.object({
        type: z.literal('tool_call_limit'),
        maxToolCalls: z.number(),
      }),
      z.object({
        type: z.literal('user_exec_approval'),
        command: z.string(),
        explanation: z.string().optional(),
        explanationError: z.boolean().optional(),
        workdir: z.string().optional(),
      }),
      z.object({
        type: z.literal('command_escalation_approval'),
        command: z.string(),
        retryOf: z.string(),
        justification: z.string(),
        workdir: z.string(),
      }),
      z.object({
        type: z.literal('file_mutation_approval'),
        title: z.string(),
        preview: z.string(),
        /**
         * Change magnitude, computed from the untruncated tool arguments so the
         * approval bar can summarize instead of rendering the whole preview.
         * Absent on approvals paused by builds before this existed.
         */
        stats: FileMutationApprovalStatsSchema.optional().catch(undefined),
        editPreview: z
          .object({ version: z.string(), diffTruncated: z.boolean().optional() })
          .optional()
          .catch(undefined),
      }),
      z.object({
        type: z.literal('app_action_approval'),
        action: z.string(),
        title: z.string(),
        preview: z.string(),
        details: AppActionApprovalDetailsSchema.optional(),
      }),
      z.object({
        type: z.literal('mcp_tool_approval'),
        serverId: z.string(),
        serverName: z.string(),
        toolName: z.string(),
        argsPreview: z.string(),
      }),
    ])
    .optional(),
  /** When the original result exceeded the size limit, the full result is stored in blob storage under this key. */
  resultStorageKey: z.string().optional(),
  /**
   * The exact model-facing output produced by the tool's toModelOutput() at execution time,
   * persisted alongside the raw result. Replayed unchanged on history resends so live and
   * historical serializations are identical. Absent on parts from before this existed; those
   * fall back to the raw-result replay.
   */
  modelOutputText: z.string().optional().catch(undefined),
  /** Live bridged-operation progress of a main-host `run_program` call; cleared on a terminal outcome. */
  progress: z
    .object({ operations: z.number(), lastTool: z.string(), startedAt: z.number() })
    .optional()
    .catch(undefined),
  /** Image produced by this tool result, promoted out of private result JSON for generic consumers. */
  resultImageStorageKey: z.string().optional(),
  resultImageMediaType: z.string().optional(),
})

export const MessageExecutorJudgeUsageSchema = z.object({
  /**
   * Cumulative input: the sum of every step's full request prompt (the loop
   * sum, billing truth). cachedInputTokens + uncachedInputTokens === this.
   */
  inputTokens: z.number().optional().catch(undefined),
  outputTokens: z.number().optional().catch(undefined),
  totalTokens: z.number().optional().catch(undefined),
  /** Prompt tokens served from the engine's prompt cache (a subset of inputTokens). */
  cachedInputTokens: z.number().optional().catch(undefined),
  /** Prompt tokens the engine actually processed fresh (inputTokens - cached). */
  uncachedInputTokens: z.number().optional().catch(undefined),
  /** The LAST step's prompt size: the engine context at the end, never a loop sum. */
  currentContextTokens: z.number().optional().catch(undefined),
  /** Number of model steps this usage aggregates. */
  steps: z.number().optional().catch(undefined),
  /** Reasoning tokens generated: a SUBSET of outputTokens, never additive with it. */
  reasoningTokens: z.number().optional().catch(undefined),
})

/**
 * Per-role duration breakdown of one Executor-Judge review: wall time across
 * the role's model steps (engine queue waits included) vs the engine's own
 * prefill/decode compute time.
 */
export const MessageExecutorJudgeTimingSchema = z.object({
  wallMs: z.number().optional().catch(undefined),
  enginePromptMs: z.number().optional().catch(undefined),
  engineDecodeMs: z.number().optional().catch(undefined),
})

/**
 * One Executor-Judge review outcome attached to the assistant message it
 * reviewed. Written by the Phase 2 runtime after (or during) a review run; the
 * timeline renders it as a distinct card with findings, iteration count and
 * per-role token usage.
 */
export const MessageExecutorJudgePartSchema = z.object({
  type: z.literal('executor-judge'),
  runId: z.string(),
  /** Main-host durable review identity, when the part is a service projection. */
  reviewId: z.string().optional(),
  mode: z.enum(['manual', 'supervised', 'autonomous']),
  status: z.enum([
    'running',
    'awaiting_approval',
    'pass',
    'unverified',
    'max_cycles',
    'stopped_by_user',
    'cancelled',
    'judge_limit',
    'judge_error',
    'invalid',
  ]),
  /** 1-based number of review cycles completed so far. */
  cycle: z.number(),
  maxCycles: z.number(),
  /** Latest Judge issues when the run ended on needs_correction or is mid-run. */
  issues: z.array(z.string()).optional(),
  /** Minor and informational findings; reported without blocking. */
  notes: z.array(z.string()).optional(),
  /** Judge verdict summary when the run passed or ended unverified. */
  summary: z.string().optional(),
  /** Detailed technical evidence behind the verdict; rendered collapsed in the UI. */
  evidence: z.array(z.string()).optional(),
  error: z.string().optional(),
  judgeModel: z.string().optional().catch(undefined),
  /** The reasoning effort the Judge ran with (only when reasoning control applies). */
  judgeReasoningEffort: z
    .enum(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    .optional()
    .catch(undefined),
  executorUsage: MessageExecutorJudgeUsageSchema.optional().catch(undefined),
  judgeUsage: MessageExecutorJudgeUsageSchema.optional().catch(undefined),
  executorTiming: MessageExecutorJudgeTimingSchema.optional().catch(undefined),
  judgeTiming: MessageExecutorJudgeTimingSchema.optional().catch(undefined),
})

export const MessageContentPartSchema = z.discriminatedUnion('type', [
  MessageTextPartSchema,
  MessageImagePartSchema,
  MessageInfoPartSchema,
  MessageAgentModeSuggestionPartSchema,
  MessageReasoningPartSchema,
  MessageToolCallPartSchema,
  MessageExecutorJudgePartSchema,
])

export const MessageContentPartsSchema = z.array(MessageContentPartSchema)

export const StreamTextResultSchema = z.object({
  contentParts: MessageContentPartsSchema,
  reasoningContent: z.string().optional(),
  usage: z.custom<MessageUsage>().optional(),
  finishReason: z.string().optional(),
})

// Tool and provider schemas
export const ToolUseScopeSchema = z.enum(['agent', 'web-browsing', 'knowledge-base', 'read-file'])

export const ModelProviderSchema = z.union([z.nativeEnum(ModelProviderEnum), z.string()])

// Message status schemas
export const MessageStatusSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('sending_file'),
    mode: z.enum(['local', 'advanced']).optional(),
  }),
  z.object({
    type: z.literal('loading_webpage'),
    mode: z.enum(['local', 'advanced']).optional(),
  }),
  z.object({
    type: z.literal('retrying'),
    attempt: z.number(),
    maxAttempts: z.number(),
    error: z.string().optional(),
    retryAt: z.number().optional(),
    statusCode: z.number().optional(),
  }),
  z.object({
    type: z.literal('preparing_tool_call'),
    toolName: z.string().optional(),
    progress: z
      .object({
        kind: z.enum(['size_kb', 'lines']),
        value: z.number(),
      })
      .optional(),
  }),
])

export const MessageBackgroundTaskSchema = z.object({
  id: z.string(),
  type: z.literal('image_generation'),
  status: z.enum(['completed', 'failed']),
  recordId: z.string(),
  startedAt: z.number(),
  finishedAt: z.number(),
  elapsedMs: z.number(),
  summary: z.string(),
})

export type MessageUsage = z.infer<typeof MessageUsageSchema>

const MessageUsageSchema = z.object({
  engineOutputTokensPerSecond: z.number().positive().finite().optional().catch(undefined),
  engineDecodeMs: z.number().positive().finite().optional().catch(undefined),
  engineInputTokensPerSecond: z.number().positive().finite().optional().catch(undefined),
  enginePromptMs: z.number().positive().finite().optional().catch(undefined),
  engineProcessedTokens: z.number().nonnegative().finite().optional().catch(undefined),
  inputTokens: z.number().optional().catch(undefined),
  /**
  The prompt size of the LAST generation step: the exact context the engine
  saw when producing this reply. An agent/Work Mode reply spans many steps
  and `inputTokens` sums the whole loop (billing truth, up to 10x a single
  prompt); the engine-context anchor needs the final step's window instead.
     */
  lastStepInputTokens: z.number().optional().catch(undefined),
  /**
  The 0-based generation step `lastStepInputTokens` measured. The prompt of
  step N excludes step N's own output, so the engine-context anchor uses this
  to count only the parts appended since the measurement — including a new
  step that already started producing while the message keeps generating.
     */
  lastStepNumber: z.number().optional().catch(undefined),
  /**
  The number of output (completion) tokens used.
     */
  outputTokens: z.number().optional().catch(undefined),
  /**
  The total number of tokens as reported by the provider.
  This number might be different from the sum of `inputTokens` and `outputTokens`
  and e.g. include reasoning tokens or other overhead.
     */
  totalTokens: z.number().optional().catch(undefined),
  /**
  The number of reasoning tokens used.
     */
  reasoningTokens: z.number().optional().catch(undefined),
  /**
  The number of cached input tokens.
     */
  cachedInputTokens: z.number().optional().catch(undefined),
})

export const MessageSchema = z.object({
  id: z.string(),
  role: z.nativeEnum(MessageRoleEnum),
  name: z.string().optional(),
  generating: z.boolean().optional(),
  /** Main-host basic chat admission and recovery identity. Stored with the reply row. */
  basicChatRun: z.object({
    id: z.string(),
    commandId: z.string(),
    userId: z.string(),
    status: z.enum(['running', 'waiting', 'completed', 'failed', 'canceled', 'interrupted']),
    /** A successful MCP tool result tainted this run; survives restart. */
    tainted: z.boolean().optional(),
  }).optional(),
  /** Remote turns play only on the requesting device, never via Desktop auto-read. */
  suppressDesktopAutoRead: z.boolean().optional(),
  /** Spoken in voice mode: the reply to this turn gets the voice-style system instruction (shared/voice-mode). */
  voiceInput: z.boolean().optional(),
  aiProvider: z.union([ModelProviderSchema, z.string()]).optional(),
  /** Display name of the generating model (e.g. "Claude API (claude-sonnet-4-6)"), for the UI only. */
  model: z.string().optional(),
  /**
   * Raw model id of the generating model (`settings.modelId`). Display names
   * are neither stable nor parseable, so this is the machine-readable
   * provenance record for a message.
   */
  modelId: z.string().optional(),
  /**
   * Thinking budget this reply ran with, stamped at generation start from the
   * session's resolved reasoning options for its model. The meta line shows it
   * as d/o/l/m/h so a t/s average can be read against the mode that produced
   * it. Absent on messages saved before the field existed.
   */
  thinkingEffort: z.enum(['default', 'off', 'low', 'medium', 'high']).optional().catch(undefined),
  style: z.string().optional(),
  files: z.array(MessageFileSchema).optional(),
  links: z.array(MessageLinkSchema).optional(),
  reasoningContent: z.string().optional().describe('deprecated, moved to contentParts'),
  contentParts: MessageContentPartsSchema,
  isStreamingMode: z.boolean().optional(),
  errorCode: z.number().optional(),
  error: z.string().optional(),
  errorExtra: z.record(z.string(), z.unknown()).optional(),
  status: z.array(MessageStatusSchema).optional(),
  /** App-generated wake-up metadata. The message remains user-role for model turn sequencing. */
  backgroundTask: MessageBackgroundTaskSchema.optional(),
  /** User message injected mid-generation via queue jumping (steering). */
  steered: z.boolean().optional(),
  wordCount: z.number().optional(),
  tokenCount: z.number().optional(), // output token count
  tokensUsed: z.number().optional(), // deprecated, use `usage` instead
  usage: MessageUsageSchema.optional().catch(undefined),
  timestamp: z.number().optional(),
  firstTokenLatency: z.number().optional(),
  /** Total wall-clock time (ms) spent generating this message (thinking + tools + text). */
  generationDuration: z.number().optional(),
  finishReason: z.string().optional(),
  tokenCountMap: TokenCountMapSchema.optional(), // estimate token count as input
  tokenCalculatedAt: TokenCalculatedAtSchema,
  tokenCountApproximate: TokenCountApproximateSchema,
  updatedAt: z.number().optional(),
  isSummary: z.boolean().optional(), // Marks message as a compaction summary
  /** On a compaction summary: attachments of the messages it covers, sent as references without their content. */
  compactedFiles: z.array(MessageFileSchema).optional(),
  compactedLinks: z.array(MessageLinkSchema).optional(),
  isForkMarker: z.boolean().optional(), // Marks a UI-only fork boundary message
  forkedFromSessionId: z.string().optional(),
})

// Compaction point schema (for context management)
export const CompactionPointSchema = z.object({
  summaryMessageId: z.string(),
  boundaryMessageId: z.string(),
  createdAt: z.number(),
})

// Session schemas
export const SessionTypeSchema = z.enum(['chat', 'picture', 'guide'])

export const MessageForkListSchema = z.object({
  id: z.string(),
  messages: z.array(MessageSchema),
})

export const MessageForkSchema = z.object({
  position: z.number(),
  lists: z.array(MessageForkListSchema),
  createdAt: z.number(),
})

export const SessionThreadSchema = z.object({
  id: z.string(),
  name: z.string(),
  messages: z.array(MessageSchema),
  createdAt: z.number(),
  compactionPoints: z.array(CompactionPointSchema).optional(),
  // The frozen session prompt-context snapshot travels with its conversation, like
  // compaction points: an archived thread restored later keeps the exact
  // Soul/memories it was generated with instead of recapturing the latest.
  sessionPromptContextSnapshot: SessionPromptContextSnapshotSchema.optional().catch(undefined),
})

// Image source schema
export const ImageSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url'), url: z.string() }),
  z.object({ type: z.literal('storage-key'), storageKey: z.string() }),
])

export const SessionHeaderSchema = z.object({
  basicChatCompaction: BasicChatCompactionRunSchema.optional().catch(undefined),
  basicChatSnapshotImported: z.literal(true).optional(),
  id: z.string(),
  type: SessionTypeSchema.optional(),
  name: z.string(),
  folderId: z.string().optional(),
  picUrl: z.string().optional(),
  starred: z.boolean().optional(),
  hidden: z.boolean().optional(), // Hidden from session list (e.g., migrated picture sessions)
  archivedAt: z.number().optional(),
  copilotId: z.string().optional(),
  assistantAvatarKey: z.string().optional(),
  backgroundImage: ImageSourceSchema.optional(),
  settings: SessionSettingsSchema.optional(),
  threadName: z.string().optional(),
})

export const SessionSchema = SessionHeaderSchema.extend({
  messages: z.array(MessageSchema),
  threads: z.array(SessionThreadSchema).optional(),
  messageForksHash: z.record(z.string(), MessageForkSchema).optional(),
  compactionPoints: z.array(CompactionPointSchema).optional(),
})

export const SessionMetaSchema = SessionHeaderSchema.pick({
  id: true,
  name: true,
  folderId: true,
  starred: true,
  hidden: true,
  archivedAt: true,
  assistantAvatarKey: true,
  picUrl: true,
  backgroundImage: true,
  type: true,
}).extend({
  hasPausedToolCall: z.boolean().optional(),
  recoveryArchived: z.boolean().optional(),
})

export const SessionMetaRecordSchema = SessionMetaSchema.extend({
  sortOrder: z.number(),
  createdAt: z.number(),
  /** When the chat was last opened; drives the sidebar time and last-used sort. Optional for older rows. */
  lastAccessedAt: z.number().optional().catch(undefined),
})

export const SessionFolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Work Mode directory this folder collects; the folder's identity for
  // automatic filing, independent of its editable name.
  workingDirectory: z.string().optional(),
  // Stable copilot identity, independent of the editable folder name.
  copilotId: z.string().optional(),
  // Project-level custom chat prompt. It replaces the default chat prompt for
  // every chat filed in this project. Absent or blank means the project
  // inherits the default chat prompt (see @shared/prompts/project-prompt).
  // Keyed by the folder id, so renaming the project keeps the prompt and
  // deleting it takes the prompt with the folder.
  prompt: z.string().optional(),
})

export const SessionMetaPageSchema = z.object({
  items: z.array(SessionMetaRecordSchema),
  nextCursor: z.number().nullable(),
  total: z.number(),
})

export const SessionThreadBriefSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().optional(),
  createdAtLabel: z.string().optional(),
  firstMessageId: z.string(),
  messageCount: z.number(),
})

// Export types inferred from schemas
export type SearchResultItem = z.infer<typeof SearchResultItemSchema>
export type SearchResult = z.infer<typeof SearchResultSchema>
export type MessageFile = z.infer<typeof MessageFileSchema>
export type MessageLink = z.infer<typeof MessageLinkSchema>
export type MessagePicture = z.infer<typeof MessagePictureSchema>
export type MessageTextPart = z.infer<typeof MessageTextPartSchema>
export type MessageImagePart = z.infer<typeof MessageImagePartSchema>
export type MessageInfoPart = z.infer<typeof MessageInfoPartSchema>
export type MessageAgentModeSuggestionPart = z.infer<typeof MessageAgentModeSuggestionPartSchema>
export type MessageReasoningPart = z.infer<typeof MessageReasoningPartSchema>
export type ImageGenerationApprovalDetails = z.infer<typeof ImageGenerationApprovalDetailsSchema>
export type AppActionApprovalDetails = z.infer<typeof AppActionApprovalDetailsSchema>
export type FileMutationApprovalStats = z.infer<typeof FileMutationApprovalStatsSchema>
export type MessageToolCallPart<Args = unknown, Result = unknown> = Omit<
  z.infer<typeof MessageToolCallPartSchema>,
  'args' | 'result'
> & {
  args?: Args
  result?: Result
  resultStorageKey?: string
  modelOutputText?: string
  resultImageStorageKey?: string
  resultImageMediaType?: string
}
export type MessageContentParts = z.infer<typeof MessageContentPartsSchema>
/** The tool-call member of the content-part union, as stored inside MessageContentParts. */
export type MessageContentToolCallPart = Extract<MessageContentParts[number], { type: 'tool-call' }>
export type StreamTextResult = z.infer<typeof StreamTextResultSchema>
export type ToolUseScope = z.infer<typeof ToolUseScopeSchema>
export type ModelProvider = z.infer<typeof ModelProviderSchema>
export type MessageStatus = z.infer<typeof MessageStatusSchema>
export type MessageBackgroundTask = z.infer<typeof MessageBackgroundTaskSchema>
export type Message = z.infer<typeof MessageSchema>
export type SessionType = z.infer<typeof SessionTypeSchema>
export type CompactionPoint = z.infer<typeof CompactionPointSchema>
export type Session = z.infer<typeof SessionSchema>
export type SessionHeader = z.infer<typeof SessionHeaderSchema>
export type SessionMeta = z.infer<typeof SessionMetaSchema>
export type SessionMetaRecord = z.infer<typeof SessionMetaRecordSchema>
export type SessionMetaPage = z.infer<typeof SessionMetaPageSchema>
export type SessionFolder = z.infer<typeof SessionFolderSchema>
export type SessionThread = z.infer<typeof SessionThreadSchema>
export type SessionThreadBrief = z.infer<typeof SessionThreadBriefSchema>
