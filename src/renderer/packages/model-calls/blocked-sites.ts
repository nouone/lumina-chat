import { BLOCKED_SITE_DOMAINS_CHANNEL, DEFAULT_BLOCKED_DOMAINS, isBlockedSiteUrl } from '@shared/blocked-sites'

import { ToolPolicyError } from '@shared/tool-admission'

export async function getBlockedSiteDomains(): Promise<readonly string[]> {
  if (typeof window !== 'undefined' && window.electronAPI) {
    return window.electronAPI.invoke(BLOCKED_SITE_DOMAINS_CHANNEL)
  }
  return DEFAULT_BLOCKED_DOMAINS
}

export class BlockedSiteError extends ToolPolicyError {
  constructor() {
    super('blocked site')
  }
}

export async function requireAllowedSite(url: string): Promise<void> {
  if (isBlockedSiteUrl(url, await getBlockedSiteDomains())) throw new BlockedSiteError()
}

export function guardSiteFetch(fetcher: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    await requireAllowedSite(url)
    return fetcher(input, { ...init, redirect: 'error' })
  }
}
