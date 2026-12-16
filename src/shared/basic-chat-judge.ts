/**
 * Slice 7h: durable Judge review record (shared host-safe schema).
 *
 * The record is the source of truth for a main-host review; the
 * `executor-judge` message part is a read-only projection written by the
 * service. Status follows the part vocabulary plus `interrupted`, used when a
 * restart cuts a running review (projected as `cancelled`).
 */
import { z } from 'zod'

export const BasicChatJudgeReviewModeSchema = z.enum(['manual', 'supervised', 'autonomous'])
export type BasicChatJudgeReviewMode = z.infer<typeof BasicChatJudgeReviewModeSchema>

export const BasicChatJudgeReviewStatusSchema = z.enum([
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
  'interrupted',
])
export type BasicChatJudgeReviewStatus = z.infer<typeof BasicChatJudgeReviewStatusSchema>

export const BasicChatJudgeReviewSchema = z.object({
  reviewId: z.string(),
  sessionId: z.string(),
  replyMessageId: z.string(),
  runId: z.string(),
  mode: BasicChatJudgeReviewModeSchema,
  status: BasicChatJudgeReviewStatusSchema,
  cycle: z.number().int().min(0),
  maxCycles: z.number().int().min(1),
  selection: z.object({
    provider: z.string().min(1),
    modelId: z.string().min(1),
  }),
  createdAt: z.number(),
  updatedAt: z.number(),
  finishedAt: z.number().optional(),
  /** User pause flag; the review keeps status running while paused. */
  paused: z.boolean().optional(),
  issues: z.array(z.string()).optional(),
  notes: z.array(z.string()).optional(),
  summary: z.string().optional(),
  evidence: z.array(z.string()).optional(),
  error: z.string().optional(),
  judgeModel: z.string().optional(),
  judgeReasoningEffort: z
    .enum(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    .optional(),
  executorUsage: z.record(z.string(), z.unknown()).optional(),
  judgeUsage: z.record(z.string(), z.unknown()).optional(),
  executorTiming: z.record(z.string(), z.unknown()).optional(),
  judgeTiming: z.record(z.string(), z.unknown()).optional(),
})

export type BasicChatJudgeReview = z.infer<typeof BasicChatJudgeReviewSchema>

export const JUDGE_TERMINAL_STATUSES: readonly BasicChatJudgeReviewStatus[] = [
  'pass',
  'unverified',
  'max_cycles',
  'stopped_by_user',
  'cancelled',
  'judge_limit',
  'judge_error',
  'invalid',
  'interrupted',
]

export function isTerminalJudgeReviewStatus(status: BasicChatJudgeReviewStatus): boolean {
  return JUDGE_TERMINAL_STATUSES.includes(status)
}

export type BasicChatJudgeAnswerAction = 'approve' | 'reject' | 'pause' | 'resume' | 'cancel' | 'steer'

export interface BasicChatJudgeAnswerCommand {
  sessionId: string
  reviewId: string
  action: BasicChatJudgeAnswerAction
  note?: string
}

export type BasicChatJudgeAnswerOutcome =
  | { status: 'ok'; review: BasicChatJudgeReview }
  | { status: 'conflict'; review: BasicChatJudgeReview; reason?: string }
  | { status: 'not-found' }

export type BasicChatJudgeStartCommand = {
  sessionId: string
  replyMessageId: string
  mode?: BasicChatJudgeReviewMode
  maxCycles?: number
  issues?: string[]
}

export type BasicChatJudgeStartOutcome =
  | { status: 'started'; review: BasicChatJudgeReview }
  | { status: 'conflict'; review?: BasicChatJudgeReview; reason: string }

export interface BasicChatJudgeMirrorEvent {
  sessionId: string
  review: BasicChatJudgeReview
}
