export const DEFAULT_BLOCKED_DOMAINS: readonly string[] = Object.freeze([
  'bankofamerica.com', 'chase.com', 'citi.com', 'wellsfargo.com', 'capitalone.com',
  'paypal.com', 'venmo.com', 'cash.app', 'stripe.com', 'wise.com',
  'fidelity.com', 'schwab.com', 'robinhood.com', 'etrade.com', 'vanguard.com',
  'amex.com', 'discover.com', 'coinbase.com', 'kraken.com', 'binance.us', 'merrilledge.com', 'interactivebrokers.com',
])

export const BLOCKED_SITE_DOMAINS_CHANNEL = 'safety:blocked-site-domains'

export function blockedSiteDomains(additions = ''): readonly string[] {
  return [...new Set([
    ...DEFAULT_BLOCKED_DOMAINS,
    ...additions.toLowerCase().split(',').map((domain) => domain.trim().replace(/\.$/, '')).filter(Boolean),
  ])]
}

function matchesHost(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

export function isBlockedSiteUrl(url: string, domains: readonly string[]): boolean {
  try {
    return matchesHost(new URL(url).hostname.replace(/\.$/, ''), domains)
  } catch {
    return false
  }
}

export function mentionsBlockedSite(source: string, domains: readonly string[]): boolean {
  const urls = source.match(/(?:https?|wss?):\/\/[^\s"'<>\x60]+/gi) ?? []
  if (urls.some((url) => isBlockedSiteUrl(url, domains))) return true
  const hosts = source.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []
  return hosts.some((host) => matchesHost(host, domains))
}

export function createBrowserSitePolicy(additions = '') {
  const domains = blockedSiteDomains(additions)
  return (url: string) => isBlockedSiteUrl(url, domains)
}
