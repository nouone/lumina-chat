import type { BrowserPartitionRequest } from './action-origin-policy'

const DEFAULT_BLOCKED_DOMAINS = [
  'bankofamerica.com', 'chase.com', 'citi.com', 'wellsfargo.com', 'capitalone.com',
  'paypal.com', 'venmo.com', 'cash.app', 'stripe.com', 'wise.com',
  'fidelity.com', 'schwab.com', 'robinhood.com', 'etrade.com', 'vanguard.com',
]

export function createBrowserSitePolicy(additions = '') {
  const domains = new Set([
    ...DEFAULT_BLOCKED_DOMAINS,
    ...additions.toLowerCase().split(',').map((domain) => domain.trim().replace(/\.$/, '')).filter(Boolean),
  ])
  return (url: string) => {
    try {
      const host = new URL(url).hostname.replace(/\.$/, '')
      return [...domains].some((domain) => host === domain || host.endsWith(`.${domain}`))
    } catch {
      return false
    }
  }
}

export function installBrowserRequestBlock(
  webRequest: { onBeforeRequest: (listener: (details: BrowserPartitionRequest, reply: (response: { cancel: boolean }) => void) => void) => void },
  isBlocked: (request: BrowserPartitionRequest) => boolean
) {
  webRequest.onBeforeRequest((request, reply) => reply({ cancel: isBlocked(request) }))
}
