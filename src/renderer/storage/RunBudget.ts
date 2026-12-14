import type { Settings } from '@shared/types'

export type RunOrigin = 'interactive' | 'autonomous' | 'scheduled'
export interface RunBudgetLimits {
  activeMs?: number
  toolCalls?: number
  tokens?: number
  costMicros?: number
}

export const UNATTENDED_RUN_LIMITS: Readonly<RunBudgetLimits> = Object.freeze({
  activeMs: 30 * 60_000,
  toolCalls: 100,
  tokens: 1_000_000,
  costMicros: 1_000_000,
})
export function resolveConfiguredBudget(settings: Pick<Settings, 'runBudgets'>, origin: RunOrigin, copilotId?: string): RunBudgetLimits {
  const overrides = settings.runBudgets
  return {
    ...(origin === 'interactive' ? overrides?.interactive : overrides?.unattended),
    ...(copilotId ? overrides?.copilots?.[copilotId] : undefined),
  }
}

export const RUN_APPROVAL_EXPIRY_MS = 4 * 60 * 60_000

export interface InferenceAmount {
  tokens: number
  costMicros?: number
}

export type InferenceMeter = 'priced' | 'unmetered' | 'local' | 'subscription' | 'unknown'

export interface InferenceReservation {
  id: string
  meter?: InferenceMeter
  startedAt?: number
  finishedAt?: number
  estimate: InferenceAmount
  charged?: InferenceAmount
  source?: 'provider' | 'partial' | 'estimated' | 'interrupted'
}

export type RunBudgetStop = 'activeMs' | 'toolCalls' | 'tokens' | 'costMicros' | 'unknownPrice' | 'approvalExpired'
export interface BudgetExtension {
  dimension: keyof RunBudgetLimits
  previous: number
  next: number
}

const maximumExtension: Record<keyof RunBudgetLimits, number> = {
  activeMs: 10 * 60_000, toolCalls: 25, tokens: 100_000, costMicros: 250_000,
}
const minimumExtension: Record<keyof RunBudgetLimits, number> = {
  activeMs: 60_000, toolCalls: 1, tokens: 4096, costMicros: 10_000,
}

export function continuationProposal(limits: RunBudgetLimits | undefined, reason: RunBudgetStop | undefined): BudgetExtension | undefined {
  if (!reason || reason === 'approvalExpired' || reason === 'unknownPrice') return
  const previous = limits?.[reason]
  if (previous === undefined) return
  const addition = Math.min(maximumExtension[reason], Math.max(minimumExtension[reason], Math.ceil(previous / 4)))
  const next = previous + addition
  if (isUsageAmount(next)) return { dimension: reason, previous, next }
}

type RunDenial = RunBudgetStop | 'inactive' | 'duplicate' | 'outcomeUnknown'
export type RunBudgetDecision = { allowed: true; remainingMs?: number } | { allowed: false; reason: RunDenial }

export const budgetStopText: Record<RunBudgetStop, string> = {
  activeMs: 'The run reached its active-time limit.',
  toolCalls: 'The run reached its tool-call limit.',
  tokens: 'The request exceeds the remaining token budget.',
  costMicros: 'The request exceeds the remaining spend budget.',
  unknownPrice: 'The provider price is unavailable for this spend-limited run.',
  approvalExpired: 'The approval expired.',
}

export class RunBudgetError extends Error {
  constructor(readonly reason: RunDenial) {
    super(reason === 'inactive' ? 'The run is no longer active.' : reason === 'duplicate' ? 'This operation was already reserved.' : reason === 'outcomeUnknown' ? 'Outcome unknown' : budgetStopText[reason])
    this.name = 'RunBudgetError'
  }
}

export function sumInference(reservations: readonly InferenceReservation[]) {
  return reservations.reduce((total, item) => {
    const amount = item.charged ?? item.estimate
    return { tokens: total.tokens + amount.tokens, costMicros: total.costMicros + (amount.costMicros ?? 0) }
  }, { tokens: 0, costMicros: 0 })
}

export function isUsageAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
