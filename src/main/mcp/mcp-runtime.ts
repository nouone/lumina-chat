// Slice 7g pass 3: main-owned MCP runtime wiring. Builds effective stdio and
// HTTP server configs from durable main settings plus the main-only secret
// store and keeps the McpService synchronized with them.

import type { MCPServerConfig } from '@chatbox/core/mcp'
import type { Settings } from '@shared/types'
import type { CredentialEncryption } from '../desktop-credential-store'
import { mainFetch } from '../main-fetch'
import { McpSecretStore } from './mcp-secrets'
import { McpService, type McpStatusEvent } from './mcp-service'

interface StoredSecrets {
  env?: Record<string, string>
  headers?: Record<string, string>
}

/**
 * Effective main-owned MCP configs: metadata from durable settings, stdio env
 * and HTTP headers from the secret store only. Values committed in renderer
 * settings are never passed to a transport.
 */
export function mainMcpServerConfigs(
  settings: Settings,
  readSecrets: (serverId: string) => StoredSecrets | undefined
): MCPServerConfig[] {
  const servers = settings.mcp?.servers ?? []
  const configs: MCPServerConfig[] = []
  for (const server of servers) {
    if (!server.enabled) continue
    const stored = readSecrets(server.id)
    if (server.transport.type === 'stdio') {
      configs.push({
        id: server.id,
        name: server.name,
        enabled: true,
        ...(server.protocolMode ? { protocolMode: server.protocolMode } : {}),
        transport: {
          type: 'stdio',
          command: server.transport.command,
          args: server.transport.args,
          ...(stored?.env && Object.keys(stored.env).length > 0 ? { env: stored.env } : {}),
        },
      })
      continue
    }
    if (server.transport.type === 'http') {
      configs.push({
        id: server.id,
        name: server.name,
        enabled: true,
        ...(server.protocolMode ? { protocolMode: server.protocolMode } : {}),
        transport: {
          type: 'http',
          url: server.transport.url,
          ...(stored?.headers && Object.keys(stored.headers).length > 0 ? { headers: stored.headers } : {}),
        },
      })
    }
  }
  return configs
}

export interface MainMcpRuntime {
  service: McpService
  secretStore: McpSecretStore
  sync(): Promise<void>
}

export function createMainMcpRuntime(options: {
  userDataDir: string
  encryption: CredentialEncryption
  secretStore?: McpSecretStore
  readSettings: () => Settings
  onStatus?: (event: McpStatusEvent) => void
}): MainMcpRuntime {
  const secretStore = options.secretStore ?? new McpSecretStore(options.userDataDir, options.encryption)
  const service = new McpService({
    ...(options.onStatus ? { onStatus: options.onStatus } : {}),
    // HTTP transports use the main-process fetch (origin-restricted per server).
    fetch: mainFetch,
    secretRevision: (serverId) => secretStore.get(serverId).revision,
  })
  let applied = new Map<string, string>()

  const sync = async () => {
    const configs = mainMcpServerConfigs(options.readSettings(), (id) => secretStore.readServerSecrets(id))
    const next = new Map(
      configs.map((config) => [
        config.id,
        JSON.stringify([config.name, config.transport, secretStore.get(config.id).revision]),
      ])
    )
    for (const serverId of applied.keys()) {
      if (!next.has(serverId)) await service.forgetServer(serverId)
    }
    for (const config of configs) {
      const fingerprint = next.get(config.id)
      if (applied.get(config.id) === fingerprint && service.serverState(config.id)?.running) continue
      await service.startServer(config)
    }
    applied = next
  }

  return { service, secretStore, sync }
}
