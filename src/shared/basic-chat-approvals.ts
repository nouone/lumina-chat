import { z } from 'zod'
import { COMMAND_APPROVAL_MODES } from './types/command-execution'

/** One service-owned deadline is derived from global settings when unsupported. */
export const DEFAULT_BASIC_CHAT_APPROVAL_TIMEOUT_MS = 4 * 60 * 60_000

export const BasicChatApprovalUiPayloadSchema = z.discriminatedUnion('type', [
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
    stats: z
      .object({
        mode: z.enum(['write', 'edit']),
        edits: z.number().optional(),
        addedLines: z.number(),
        removedLines: z.number(),
        approximate: z.boolean().optional(),
      })
      .optional(),
    editPreview: z
      .object({ version: z.string(), diffTruncated: z.boolean().optional() })
      .optional(),
  }),
  z.object({
    // The same card the renderer shows for app actions; main uses it for browser scripts.
    type: z.literal('app_action_approval'),
    action: z.string(),
    title: z.string(),
    preview: z.string(),
  }),
  z.object({
    type: z.literal('mcp_tool_approval'),
    serverId: z.string(),
    serverName: z.string(),
    /** Raw MCP tool name on its server. */
    toolName: z.string(),
    /** Bounded argument preview; never carries server secrets. */
    argsPreview: z.string(),
  }),
])

export type BasicChatApprovalUiPayload = z.infer<typeof BasicChatApprovalUiPayloadSchema>

const SafetyListsSchema = z.object({
  blockedSites: z.array(z.string()),
  protectedFolders: z.array(z.string()),
  alwaysAskCommands: z.array(z.string()),
})

/** The session policy context the decision was made against. */
export const BasicChatApprovalPolicyContextSchema = z.object({
  approvalMode: z.enum(COMMAND_APPROVAL_MODES),
  workingDirectories: z.array(z.string()),
  safety: SafetyListsSchema,
  /** Run taint at request time; re-checks use this saved value. Optional for older records. */
  tainted: z.boolean().optional(),
})

export type BasicChatApprovalPolicyContext = z.infer<typeof BasicChatApprovalPolicyContextSchema>

export const BasicChatApprovalExecutionSchema = z.object({
  /** Recorded before the tool is invoked; a restart never re-runs without a known outcome. */
  intentAt: z.number(),
  completedAt: z.number().optional(),
  outcome: z.enum(['completed', 'failed', 'unknown']).optional(),
})

export type BasicChatApprovalExecution = z.infer<typeof BasicChatApprovalExecutionSchema>

/** MCP server binding the reviewed remote call is valid against. */
export const BasicChatApprovalMcpBindingSchema = z.object({
  serverId: z.string(),
  configRevision: z.string(),
})

export type BasicChatApprovalMcpBinding = z.infer<typeof BasicChatApprovalMcpBindingSchema>

/**
 * PTC nested binding: a persisted request for an inner `run_program` call,
 * bound to the paused outer tool part (`toolCallId`) and the parked bridge
 * call. `args` is the reviewed inner input (arguments digest is over it).
 */
export const BasicChatApprovalNestedBindingSchema = z.object({
  executionId: z.string(),
  callId: z.string(),
  callIndex: z.number().int(),
  args: z.record(z.string(), z.unknown()),
})

export type BasicChatApprovalNestedBinding = z.infer<typeof BasicChatApprovalNestedBindingSchema>

export const BasicChatApprovalRequestSchema = z.object({
  requestId: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  replyMessageId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  /** Canonical working directory the reviewed call is bound to. */
  workingDirectory: z.string(),
  argumentsDigest: z.string(),
  uiPayload: BasicChatApprovalUiPayloadSchema,
  policy: BasicChatApprovalPolicyContextSchema,
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  createdAt: z.number(),
  expiresAt: z.number(),
  answeredBy: z.string().optional(),
  resolvedAt: z.number().optional(),
  resolutionReason: z.string().optional(),
  execution: BasicChatApprovalExecutionSchema.optional(),
  /** Present for `mcp_tool_approval` requests: bound server config revision. */
  mcp: BasicChatApprovalMcpBindingSchema.optional(),
  /** Present for a nested PTC inner call: the parked bridge call it answers. */
  nested: BasicChatApprovalNestedBindingSchema.optional(),
})

export type BasicChatApprovalRequest = z.infer<typeof BasicChatApprovalRequestSchema>

export const BasicChatApprovalDecisionSchema = z.enum(['approve', 'deny'])
export type BasicChatApprovalDecision = z.infer<typeof BasicChatApprovalDecisionSchema>
