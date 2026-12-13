import { getProviderDefinition } from '@shared/providers/registry'

/** Accepts bare hosts (e.g. `localhost:3000`) like the main process URL normalizer. */
function withScheme(host: string): string {
  if (/^https?:\/\//i.test(host)) return host
  return /^(localhost|127\.|\[::1\])/i.test(host) ? `http://${host}` : `https://${host}`
}

/**
 * The provider page a chat opens. An explicitly configured Provider Page
 * wins; with no segment entered, the provider's default configured page is
 * used (its API host root, API path stripped), so any provider works without
 * extra setup.
 */
export function resolveMonitorUrl(value?: string, apiHost?: string): string | undefined {
  const path = value?.trim()
  const host = apiHost?.trim()
  if (!path && !host) return undefined
  try {
    const base = host ? new URL(withScheme(host)) : undefined
    const url = path
      ? /^https?:\/\//i.test(path)
        ? new URL(path)
        : new URL(path, base ?? new URL('http://localhost'))
      : // No monitor path: the root site is the host origin, API path stripped.
        new URL('/', base ?? new URL('http://localhost'))
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {
    // The address may be incomplete while editing.
  }
  return undefined
}

/**
 * The provider page for a chat: the chat's configured page when entered, else
 * the provider's default configured page (its saved or definition-default API
 * host root). Used everywhere the provider page is resolved so untouched
 * default providers still get one.
 */
export function resolveProviderPageUrl(
  providerId: string | undefined,
  settings: { monitorUrl?: string; apiHost?: string } | undefined
): string | undefined {
  const apiHost = settings?.apiHost?.trim() || getProviderDefinition(providerId ?? '')?.defaultSettings?.apiHost
  return resolveMonitorUrl(settings?.monitorUrl, apiHost)
}

/**
 * A named segment of the provider page (e.g. `/health`), resolved against the
 * page's own origin: a full configured page URL when set, else the API host.
 */
export function resolveProviderSegmentUrl(
  settings: { monitorUrl?: string; apiHost?: string } | undefined,
  segment: { label?: string; path?: string }
): string | undefined {
  const path = segment.path?.trim()
  if (!path) return undefined
  const configured = settings?.monitorUrl?.trim()
  const base = configured && /^https?:\/\//i.test(configured) ? configured : settings?.apiHost?.trim()
  if (!base) return undefined
  try {
    // Join below the base's own path (a bare `/health` must not drop it), so a
    // configured page like http://engine.example/ui yields .../ui/health.
    const baseHref = new URL(/^https?:\/\//i.test(base) ? base : withScheme(base)).href
    const url = new URL(path.replace(/^\//, ''), baseHref.endsWith('/') ? baseHref : `${baseHref}/`)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {
    // The address may be incomplete while editing.
  }
  return undefined
}