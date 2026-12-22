import { browserNetworkOrigin, type BlockedBrowserRequest } from '@shared/browser-origin'

export interface BrowserPartitionRequest {
  url: string
  webContentsId?: number
  method?: string
  resourceType?: string
}

interface OriginScope {
  runId: string
  pageOrigin: string
  userOrigins: ReadonlySet<string>
  actionOrigins: ReadonlySet<string>
  /** The run may reach any origin that is not blocked. */
  anyOrigin: boolean
  report: (request: BlockedBrowserRequest) => void
}

/** Partition-level origin policy. Scope survives action completion while its run owns the tab. */
export function createBrowserActionOriginPolicy(isBlockedSite: (url: string) => boolean, blockUnattributed = false) {
  const tabs = new Map<number, OriginScope>()
  const exactOrigins = (values: readonly string[]) => new Set(values.flatMap((value) => {
    const origin = browserNetworkOrigin(value)
    return origin === value && !isBlockedSite(origin) ? [origin] : []
  }))

  function startAction(input: {
    webContentsId: number
    runId: string
    currentUrl: string
    userOrigins: readonly string[]
    actionOrigins: readonly string[]
    anyOrigin?: boolean
    report: OriginScope['report']
  }) {
    const pageOrigin = browserNetworkOrigin(input.currentUrl)
    if (!pageOrigin || isBlockedSite(pageOrigin)) throw new Error('Scripts are forbidden on this origin.')
    const existing = tabs.get(input.webContentsId)
    if (existing && existing.runId !== input.runId) throw new Error('This tab belongs to another active run.')
    if (existing && !existing.anyOrigin && existing.pageOrigin !== pageOrigin && !existing.userOrigins.has(pageOrigin)) {
      throw new Error('The current page origin was not approved for this run.')
    }
    const actionOrigins = exactOrigins(input.actionOrigins)
    if (existing && actionOrigins.size > 0) {
      throw new Error('Open a fresh tab before approving a one-time origin. Earlier scripts may still have timers in this tab.')
    }
    const scope: OriginScope = {
      runId: input.runId,
      pageOrigin,
      userOrigins: exactOrigins(input.userOrigins),
      actionOrigins,
      anyOrigin: input.anyOrigin === true,
      report: input.report,
    }
    tabs.set(input.webContentsId, scope)
    return {
      endAction() {
        if (tabs.get(input.webContentsId) === scope) scope.actionOrigins = new Set()
      },
    }
  }

  function deny(request: BrowserPartitionRequest): boolean {
    const id = request.webContentsId
    const scope = id === undefined ? undefined : tabs.get(id)
    const origin = browserNetworkOrigin(request.url)
    const unattributed = id === undefined || id <= 0
    const socket = request.resourceType === 'webSocket' || /^wss?:/i.test(request.url)
    const reason = isBlockedSite(request.url)
      ? 'blocked-site'
      : unattributed && (blockUnattributed || tabs.size > 0)
        ? 'unattributed-request'
        : (socket && !scope) || (scope && !scope.anyOrigin && (!origin || (origin !== scope.pageOrigin && !scope.userOrigins.has(origin) && (socket || !scope.actionOrigins.has(origin)))))
          ? 'outside-approved-origins'
          : undefined
    if (!reason) return false
    const log = (owner: OriginScope) => {
      try {
        owner.report({ runId: owner.runId, webContentsId: id, origin, method: request.method, reason })
      } catch {
        // Losing the recipient cannot authorize a blocked request.
      }
    }
    if (scope) log(scope)
    else if (unattributed) {
      const owners = new Set<string>()
      for (const owner of tabs.values()) {
        if (!owners.has(owner.runId)) log(owner)
        owners.add(owner.runId)
      }
    }
    return true
  }

  return {
    startAction,
    deny,
    ownsTab: (webContentsId: number, runId: string) => tabs.get(webContentsId)?.runId === runId,
    /** The caller must dispose the document before dropping its restriction. */
    tabDestroyed(webContentsId: number) {
      tabs.delete(webContentsId)
    },
  }
}
