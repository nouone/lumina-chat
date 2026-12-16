/**
 * Slice 7h: main-host Judge review helpers (schemas, reasoning resolution and
 * durable-record -> message-part projection).
 */
import { SystemProviders } from '@shared/defaults'
import type { BasicChatJudgeReview } from '@shared/basic-chat-judge'
import type { MessageContentParts, ProviderModelInfo, ProviderOptions, SessionSettings, Settings } from '@shared/types'
import {
  getReasoningControlCapabilities,
  getReasoningControlOptions,
  getReasoningProviderOptions,
  type ReasoningControlLevel,
  resolveJudgeReasoningLevel,
} from '@shared/utils/reasoning-control'
import { enrichModelFromRegistry } from '@shared/model-registry/enrich'
import { z } from 'zod'

const sessionIdSchema = z.string().min(1).max(256)

export const judgeStartCommandSchema = z
  .object({
    sessionId: sessionIdSchema,
    replyMessageId: z.string().min(1).max(256),
    mode: z.enum(['manual', 'supervised', 'autonomous']).optional(),
    maxCycles: z.number().int().min(1).max(5).optional(),
    issues: z.array(z.string().min(1).max(2000)).max(50).optional(),
  })
  .strict()

export const judgeAnswerSchema = z
  .object({
    sessionId: sessionIdSchema,
    reviewId: z.string().min(1).max(256),
    action: z.enum(['approve', 'reject', 'pause', 'resume', 'cancel', 'steer']),
    note: z.string().max(2000).optional(),
    clientId: z.string().trim().min(1).max(256),
  })
  .strict()

export const judgeAnswerIpcSchema = z
  .object({
    sessionId: sessionIdSchema,
    reviewId: z.string().min(1).max(256),
    action: z.enum(['approve', 'reject', 'pause', 'resume', 'cancel', 'steer']),
    note: z.string().max(2000).optional(),
  })
  .strict()

export const judgeReadSchema = z.object({ sessionId: sessionIdSchema }).strict()

function resolveJudgeModelInfo(providerId: string, modelId: string, settings: Settings | undefined): ProviderModelInfo | undefined {
  interface NamedProvider {
    id: string
    defaultSettings?: { models?: ProviderModelInfo[] }
  }
  try {
    const state = settings as unknown as {
      customProviders?: NamedProvider[]
      providers?: Record<string, { models?: ProviderModelInfo[] }>
    }
    const base = [...(SystemProviders() as NamedProvider[]), ...(state?.customProviders ?? [])].find(
      (provider) => provider.id === providerId
    )
    const models = state?.providers?.[providerId]?.models ?? base?.defaultSettings?.models ?? []
    return models.find((model) => model.modelId === modelId)
  } catch {
    return undefined
  }
}

/** Resolve the Judge's reasoning level/provider options from durable settings. */
export function resolveMainJudgeReasoning(
  sessionSettings: SessionSettings | undefined,
  globalSettings: Settings | undefined,
  provider: string,
  modelId: string
): { level?: ReasoningControlLevel; providerOptions?: ProviderOptions } {
  const configuredModel = resolveJudgeModelInfo(provider, modelId, globalSettings) ?? { modelId }
  const modelInfo = enrichModelFromRegistry(configuredModel, provider)
  if (!getReasoningControlCapabilities(provider, modelInfo).supported) return {}
  const options = getReasoningControlOptions(provider, modelInfo)
  const configured =
    sessionSettings?.executorJudge?.judgeReasoningEffort ??
    globalSettings?.executorJudge?.judgeReasoningEffort
  const level = resolveJudgeReasoningLevel(configured, options)
  const providerOptions = getReasoningProviderOptions(provider, modelInfo, level, undefined)
  return { level, ...(providerOptions ? { providerOptions } : {}) }
}

type ExecutorJudgePart = Extract<MessageContentParts[number], { type: 'executor-judge' }>

/** Read-only projection of a durable review record into the message part. */
export function executorJudgePartFromReview(review: BasicChatJudgeReview): ExecutorJudgePart {
  const status = review.status === 'interrupted' ? 'cancelled' : review.status
  const usage = (value: unknown) =>
    value && typeof value === 'object' ? (value as ExecutorJudgePart['executorUsage']) : undefined
  const timing = (value: unknown) =>
    value && typeof value === 'object' ? (value as ExecutorJudgePart['executorTiming']) : undefined
  return {
    type: 'executor-judge',
    runId: review.runId,
    reviewId: review.reviewId,
    mode: review.mode,
    status,
    cycle: review.cycle,
    maxCycles: review.maxCycles,
    ...(review.issues ? { issues: review.issues } : {}),
    ...(review.notes?.length ? { notes: review.notes } : {}),
    ...(review.summary ? { summary: review.summary } : {}),
    ...(review.evidence?.length ? { evidence: review.evidence } : {}),
    ...(review.error ? { error: review.error } : {}),
    ...(review.judgeModel ? { judgeModel: review.judgeModel } : {}),
    ...(review.judgeReasoningEffort ? { judgeReasoningEffort: review.judgeReasoningEffort } : {}),
    ...(review.executorUsage ? { executorUsage: usage(review.executorUsage) } : {}),
    ...(review.judgeUsage ? { judgeUsage: usage(review.judgeUsage) } : {}),
    ...(review.executorTiming ? { executorTiming: timing(review.executorTiming) } : {}),
    ...(review.judgeTiming ? { judgeTiming: timing(review.judgeTiming) } : {}),
  }
}
