// Slice 7g pass 1: main-owned MCP service for stdio servers. The core MCP
// controller runs in main with a direct StdioClientTransport; no
// `mcp:stdio-transport:*` IPC is involved on this path.
// Slice 7g pass 3: server binding metadata (config revision, running state,
// normalized tool lookup) for persisted MCP tool approvals.

import { createHash, randomUUID } from 'node:crypto'
import {
  createMCPController,
  type MCPController,
  type MCPPlatformDependencies,
  type MCPServerConfig,
  type MCPServerStatus,
  type MCPTransportConfig,
  normalizeMcpToolName,
} from '@chatbox/core/mcp'
import type { Transport } from '@modelcontextprotocol/client'
import type { ToolSet } from 'ai'
import { getLogger } from '../util'
import { createDirectStdioTransport } from './stdio-transport'

export interface McpStatusEvent {
  serverId: string
  status: MCPServerStatus
}

export interface McpServiceOptions {
  /** Main pushes every status transition to the renderer through this callback. */
  onStatus?: (event: McpStatusEvent) => void
  /** Main-process fetch used by HTTP/SSE transports (origin-restricted per server). */
  fetch?: typeof fetch
  /** Persisted main secret-store revision for a server; part of the config revision. */
  secretRevision?: (serverId: string) => number
}

/** Main-owned binding metadata for one running MCP tool. */
export interface McpToolBinding {
  serverId: string
  serverName: string
  /** Raw MCP tool name on its server. */
  toolName: string
  configRevision: string
  running: boolean
}

export interface McpServerState {
  configRevision: string
  running: boolean
}

function configFingerprint(config: MCPServerConfig): string {
  const transport =
    config.transport.type === 'stdio'
      ? { type: 'stdio', command: config.transport.command, args: config.transport.args }
      : { type: 'http', url: config.transport.url }
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: config.id,
        name: config.name,
        enabled: config.enabled,
        protocolMode: config.protocolMode ?? null,
        transport,
      })
    )
    .digest('hex')
    .slice(0, 16)
}

export class McpService {
  private readonly controller: MCPController
  private readonly listeners = new Set<(event: McpStatusEvent) => void>()
  private readonly subscribed = new Set<string>()
  private readonly configs = new Map<string, MCPServerConfig>()
  private readonly logger = getLogger('mcp:service')

  constructor(private readonly options: McpServiceOptions = {}) {
    this.controller = createMCPController(this.dependencies())
  }

  private dependencies(): MCPPlatformDependencies {
    return {
      mobile: false,
      createStdioTransport: async (config: Extract<MCPTransportConfig, { type: 'stdio' }>) => {
        const { transport } = await createDirectStdioTransport({
          command: config.command,
          args: config.args,
          ...(config.env ? { env: config.env } : {}),
        })
        return transport as unknown as Transport
      },
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      reportSchemaWarning: (message) => this.logger.warn(message),
    }
  }

  onStatus(listener: (event: McpStatusEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emitStatus(event: McpStatusEvent): void {
    this.options.onStatus?.(event)
    for (const listener of this.listeners) listener(event)
  }

  private subscribeServer(serverId: string): void {
    if (this.subscribed.has(serverId)) return
    this.subscribed.add(serverId)
    this.controller.subscribeToServerStatus(serverId, (status) => {
      this.emitStatus({ serverId, status })
    })
  }

  /** Starts one main-owned server over stdio, HTTP or SSE (non-interactive; no OAuth browser round trip). */
  async startServer(config: MCPServerConfig): Promise<void> {
    this.configs.set(config.id, config)
    const starting = this.controller.startServer(config, { interactive: false })
    this.subscribeServer(config.id)
    await starting
  }

  async stopServer(serverId: string): Promise<void> {
    await this.controller.stopServer(serverId)
  }

  /** Stops a server and forgets its config (disabled or removed server). */
  async forgetServer(serverId: string): Promise<void> {
    await this.controller.stopServer(serverId)
    this.configs.delete(serverId)
  }

  /** Stops every server this service owns (app quit). */
  async stop(): Promise<void> {
    for (const serverId of [...this.controller.servers.keys()]) {
      await this.stopServer(serverId)
    }
  }

  /** Normalized (`mcp__<server>__<tool>`) schemas and tool handlers of running servers. */
  getAvailableTools(): ToolSet {
    return this.controller.getAvailableTools()
  }

  /** Main-owned config revision for a server (config fingerprint + secret-store revision). */
  serverRevision(serverId: string): string {
    const config = this.configs.get(serverId) ?? this.controller.servers.get(serverId)?.config
    const fingerprint = config ? configFingerprint(config) : 'unknown'
    return `${fingerprint}:${this.options.secretRevision?.(serverId) ?? 0}`
  }

  /** Running state and bound config revision for answer-time revalidation. */
  serverState(serverId: string): McpServerState | undefined {
    const config = this.configs.get(serverId) ?? this.controller.servers.get(serverId)?.config
    if (!config) return undefined
    const instance = this.controller.getServer(serverId)
    return { configRevision: this.serverRevision(serverId), running: instance?.status.state === 'running' }
  }

  /** Resolves a normalized MCP tool name to its server binding metadata. */
  describeTool(normalizedToolName: string): McpToolBinding | undefined {
    for (const { instance, config } of this.controller.servers.values()) {
      if (instance.status.state !== 'running') continue
      for (const toolName of Object.keys(instance.getAvailableTools())) {
        if (normalizeMcpToolName(config.name, toolName) !== normalizedToolName) continue
        return {
          serverId: config.id,
          serverName: config.name,
          toolName,
          configRevision: this.serverRevision(config.id),
          running: true,
        }
      }
    }
    return undefined
  }

  /** In-process tool call by normalized MCP tool name. */
  async callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const tool = this.controller.getAvailableTools()[toolName]
    if (!tool || typeof tool.execute !== 'function') {
      throw new Error(`MCP tool "${toolName}" is not available.`)
    }
    return await tool.execute(
      args as never,
      {
        toolCallId: randomUUID(),
        messages: [],
        abortSignal: signal ?? new AbortController().signal,
      } as never
    )
  }
}
