// Slice 7g pass 1: main-owned MCP service for stdio servers. The core MCP
// controller runs in main with a direct StdioClientTransport; no
// `mcp:stdio-transport:*` IPC is involved on this path.

import { randomUUID } from 'node:crypto'
import {
  createMCPController,
  type MCPController,
  type MCPPlatformDependencies,
  type MCPServerConfig,
  type MCPServerStatus,
  type MCPTransportConfig,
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
}

export class McpService {
  private readonly controller: MCPController
  private readonly listeners = new Set<(event: McpStatusEvent) => void>()
  private readonly subscribed = new Set<string>()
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

  /** Starts one main-owned stdio server (non-interactive; no OAuth browser round trip). */
  async startServer(config: MCPServerConfig): Promise<void> {
    const starting = this.controller.startServer(config, { interactive: false })
    this.subscribeServer(config.id)
    await starting
  }

  async stopServer(serverId: string): Promise<void> {
    await this.controller.stopServer(serverId)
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
