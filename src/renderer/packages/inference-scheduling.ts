/**
 * Inference scheduling plumbing.
 *
 * Thin adapter between the app's workload call sites and the standalone
 * InferenceScheduler (src/shared/inference/local-scheduler.ts). It does not
 * touch scheduler internals; it registers configured providers with their
 * concurrency limits and exposes a small start helper for the workload
 * types: desktop chat (interactive), Judge reviews (judge), scheduled /
 * background runs (scheduled), and image generation (image).
 */

import {
  type InferencePriority,
  InferenceScheduler,
  type ScheduledHandle,
  type SchedulerStatus,
} from '@shared/inference/local-scheduler'
import { resolveProviderConcurrency } from '@shared/inference/provider-concurrency'
import { getLogger } from '@/lib/utils'
import { settingsStore } from '@/stores/settingsStore'
import { enqueueMainInference } from './main-inference-scheduler'

export {
  isLoopbackHost,
  REMOTE_DEFAULT_CONCURRENCY,
  resolveProviderConcurrency,
} from '@shared/inference/provider-concurrency'

const log = getLogger('inference-scheduling')

/** Local scheduler for web, mobile and desktop without main-host basic chat. */
export const inferenceScheduler = new InferenceScheduler()

let syncSubscribed = false

/**
 * Register every configured provider (built-in records plus custom provider
 * entries) with the scheduler, deriving concurrency limits from settings.
 * Idempotent; safe to call at startup and on every settings change.
 */
export function syncInferenceProviders(): void {
  if (typeof window !== 'undefined' && window.electronAPI?.mainInferenceScheduling) return
  const settings = settingsStore.getState().getSettings()
  const customIds = new Map((settings.customProviders ?? []).map((p) => [p.id, p.name]))
  const providerIds = new Set([...Object.keys(settings.providers ?? {}), ...customIds.keys()])
  for (const providerId of providerIds) {
    const name = customIds.get(providerId)
    inferenceScheduler.registerProvider(providerId, {
      ...(name !== undefined ? { name } : {}),
      concurrency: resolveProviderConcurrency(providerId, settings),
    })
  }
  if (!syncSubscribed) {
    syncSubscribed = true
    // Re-register whenever the providers slice changes so concurrency-limit
    // edits take effect without an app restart.
    settingsStore.subscribe((state, previous) => {
      if (state.providers !== previous.providers || state.customProviders !== previous.customProviders) {
        try {
          syncInferenceProviders()
        } catch (error) {
          log.error('Provider re-registration failed:', error)
        }
      }
    })
  }
}

/**
 * Acquire a scheduler slot for one inference request. Callers release it with
 * markTerminated() at confirmed termination, or markContinuation() at a
 * durable continuation point.
 */
export function startInferenceRequest(
  providerId: string,
  priority: InferencePriority,
  keys?: { sessionKey?: string; cacheKey?: string }
): ScheduledHandle {
  const spec = { providerId, priority, ...keys }
  const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
  const handle = desktop?.mainInferenceScheduling
    ? enqueueMainInference(desktop.invoke, spec, (error) => log.error('Inference scheduling IPC failed:', error))
    : inferenceScheduler.enqueue(spec)
  if (keys?.sessionKey) activeBySession.set(keys.sessionKey, handle)
  return handle
}

/**
 * The most recent interactive request's handle for a chat session, for live
 * status display. Overwritten by the next call for that session; a session
 * runs at most one interactive request at a time, so this is never stale in
 * a way that matters (a finished request simply reports state 'done').
 */
const activeBySession = new Map<string, ScheduledHandle>()

export function getSessionRequestHandle(sessionKey: string): ScheduledHandle | undefined {
  return activeBySession.get(sessionKey)
}

export function getSessionRequestStatus(sessionKey: string): SchedulerStatus | undefined {
  return activeBySession.get(sessionKey)?.status()
}
