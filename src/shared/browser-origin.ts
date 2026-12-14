export function browserNetworkOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    return ['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) ? parsed.origin : null
  } catch {
    return null
  }
}

export interface BlockedBrowserRequest {
  runId: string
  webContentsId?: number
  origin: string | null
  method?: string
  reason: 'blocked-site' | 'outside-approved-origins' | 'unattributed-request'
}
