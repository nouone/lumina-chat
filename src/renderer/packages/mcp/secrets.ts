// Slice 7g pass 2: renderer side of the main-owned MCP secret store. Reads are
// redacted summaries; writes are service commands that never echo values.

import { MCP_SECRETS, type McpOAuthState, type McpSecretSummary, type McpSecretUpdate } from '@shared/mcp-secrets'

export type McpOAuthPatch = NonNullable<McpSecretUpdate['oauth']>

// Values the renderer client wrote during this session; persistence lives in main.
const oauthCache = new Map<string, McpOAuthState>()

function hostAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.electronAPI?.invoke === 'function'
}

export async function readMcpSecrets(): Promise<McpSecretSummary[]> {
  if (!hostAvailable()) return []
  return (await window.electronAPI.invoke(MCP_SECRETS.read)) as McpSecretSummary[]
}

export async function updateMcpSecrets(command: McpSecretUpdate): Promise<McpSecretSummary | undefined> {
  if (!hostAvailable()) return undefined
  return (await window.electronAPI.invoke(MCP_SECRETS.update, command)) as McpSecretSummary
}

export async function deleteMcpSecrets(serverId: string): Promise<void> {
  if (!hostAvailable()) return
  await window.electronAPI.invoke(MCP_SECRETS.delete, serverId)
}

export function cachedMcpOAuthState(serverId: string): McpOAuthState | undefined {
  return oauthCache.get(serverId)
}

/** Applies the patch to the session cache and sends the write command to main. */
export function writeMcpOAuthPatch(serverId: string, patch: McpOAuthPatch): void {
  const current: Record<string, unknown> = { ...(oauthCache.get(serverId) ?? {}) }
  for (const field of ['clientInformation', 'tokens', 'codeVerifier'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (value === null) delete current[field]
    else current[field] = value
  }
  if (Object.keys(current).length === 0) oauthCache.delete(serverId)
  else oauthCache.set(serverId, current as McpOAuthState)
  void updateMcpSecrets({ serverId, oauth: patch }).catch((error) => {
    console.error('Failed to persist MCP OAuth state', error)
  })
}
