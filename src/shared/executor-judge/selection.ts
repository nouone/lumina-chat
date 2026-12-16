import type { SessionSettings } from '@shared/types'
import { EJ_MAX_CYCLES_DEFAULT, normalizeMaxCycles } from './orchestrator'

/** Judge selection from durable session settings; falls back to the session's own model. */
export function resolveJudgeSelection(settings: SessionSettings | undefined): {
  provider: string | undefined
  modelId: string | undefined
} {
  const judge = settings?.executorJudge
  return {
    provider: judge?.judgeProvider || settings?.provider,
    modelId: judge?.judgeModelId || settings?.modelId,
  }
}

export function resolveSessionMaxCycles(settings: SessionSettings | undefined): number {
  return normalizeMaxCycles(settings?.executorJudge?.maxCycles ?? EJ_MAX_CYCLES_DEFAULT)
}

/**
 * The run's engine-side conversation label: exactly 8 pill-safe characters.
 * Shared so main-host reviews keep the same temporary-conversation identity.
 */
export function buildRunLabel(runCounter: number): string {
  const time = Date.now().toString(36).slice(-4)
  const seq = (runCounter % 1296).toString(36).padStart(2, '0')
  return `ej${time}${seq}`
}
