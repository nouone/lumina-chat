import type { Settings } from '@shared/types'

/** True for an API host on this machine: localhost, *.localhost, 127.0.0.0/8 or ::1. */
export function isLoopbackApiHost(apiHost: string | undefined): boolean {
  const value = apiHost?.trim()
  if (!value) return false
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

/**
 * Image generation on a provider served from this machine (such as sd-server on
 * 127.0.0.1) costs nothing and leaves nothing, so it starts without the
 * approval card that billable providers need.
 */
export function isLocalImageProvider(settings: Pick<Settings, 'providers'>, provider: string): boolean {
  return isLoopbackApiHost(settings.providers?.[provider]?.apiHost)
}
