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
import type { Settings } from '@shared/types'
import { getLogger } from '@/lib/utils'
import { settingsStore } from '@/stores/settingsStore'

const log = getLogger('inference-scheduling')

/** Concurrency granted to remote providers when no explicit limit is set. */
export const REMOTE_DEFAULT_CONCURRENCY = 8

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1']

/** Shared scheduler instance for all renderer workload call sites. */
export const inferenceScheduler = new InferenceScheduler()

/** Whether an API host string points at a loopback (local-machine) address. */
export function isLoopbackHost(apiHost: string | undefined): boolean {
  if (!apiHost) return false
  try {
    const hostname = new URL(apiHost).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return LOOPBACK_HOSTS.includes(hostname)
  } catch {
    return false
  }
}

/**
 * Resolve the concurrency limit for a provider: the explicit
 * concurrencyLimit setting wins; otherwise local loopback hosts get 1 and
 * everything else (including hosts-less built-ins) gets the remote default.
 */
export function resolveProviderConcurrency(providerId: string, settings: Pick<Settings, 'providers'>): number {
  const providerSettings = settings.providers?.[providerId]
  if (providerSettings?.concurrencyLimit !== undefined) {
    return providerSettings.concurrencyLimit
  }
  if (isLoopbackHost(providerSettings?.apiHost)) return 1
  return REMOTE_DEFAULT_CONCURRENCY
}

let syncSubscribed = false

/**
 * Register every configured provider (built-in records plus custom provider
 * entries) with the scheduler, deriving concurrency limits from settings.
 * Idempotent; safe to call at startup and on every settings change.
 */
export function syncInferenceProviders(): void {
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
  const handle = inferenceScheduler.enqueue({ providerId, priority, ...keys })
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
