import type { Settings } from '@shared/types'
import { LOCAL_ENGINE_API_HOSTS } from '@shared/providers/local-engine-defaults'

/** Concurrency granted to remote providers when no explicit limit is set. */
export const REMOTE_DEFAULT_CONCURRENCY = 8

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1']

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
 * Built-in local engine providers count as loopback even before a host is
 * persisted: their registered default is a 127.0.0.1 address.
 */
export function resolveProviderConcurrency(providerId: string, settings: Pick<Settings, 'providers'>): number {
  const providerSettings = settings.providers?.[providerId]
  if (providerSettings?.concurrencyLimit !== undefined) {
    return providerSettings.concurrencyLimit
  }
  if (isLoopbackHost(providerSettings?.apiHost ?? LOCAL_ENGINE_API_HOSTS[providerId])) return 1
  return REMOTE_DEFAULT_CONCURRENCY
}
