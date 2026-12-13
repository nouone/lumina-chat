/**
 * Whether a tab's address is the monitor page. Engines often redirect the
 * configured address (trailing slash, index page, #route, or a login handoff),
 * so an exact string match would never find the tab once the page has moved:
 * same origin and the same path, or a path below it, counts. Hash-routed UIs
 * (e.g. http://host/#monitor) put the page in the hash, which is matched too.
 */
export function isMonitorAddress(pageUrl: string, monitorUrl: string): boolean {
  if (!pageUrl || !monitorUrl) return false
  if (pageUrl === monitorUrl) return true
  try {
    const page = new URL(pageUrl)
    const monitor = new URL(monitorUrl)
    if (page.origin !== monitor.origin) return false
    const trim = (path: string) => path.replace(/\/(index\.html?)?$/i, '')
    const pagePath = trim(page.pathname)
    const monitorPath = trim(monitor.pathname)
    const samePath = pagePath === monitorPath || (monitorPath !== '' && pagePath.startsWith(`${monitorPath}/`))
    if (!samePath) return false
    // Hash-routed UIs (e.g. http://host/#monitor) put the page in the hash.
    if (!monitor.hash) return true
    return page.hash === monitor.hash || page.hash.startsWith(`${monitor.hash}/`)
  } catch {
    return false
  }
}