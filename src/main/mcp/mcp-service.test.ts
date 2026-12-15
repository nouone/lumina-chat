// Slice 7g pass 1: main-owned MCP service against a fixture stdio server.
// Slice 7g pass 5: main-owned HTTP/SSE servers against a local HTTP fixture.
import { once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { MCPServerConfig } from '@chatbox/core/mcp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpService, type McpStatusEvent } from './mcp-service'

const fixtureScript = `
import readline from 'node:readline'

const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const sendError = (id, code, message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n')
const tools = [
  { name: 'echo', description: 'Echo the supplied text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'pid', description: 'Return the server process id', inputSchema: { type: 'object', properties: {} } },
  { name: 'exit', description: 'Write to stderr and exit', inputSchema: { type: 'object', properties: {} } },
]

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const { id, method, params } = message
  if (method === 'server/discover') return sendError(id, -32601, 'Method not found')
  if (method === 'initialize') {
    return send(id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } })
  }
  if (method === 'tools/list') return send(id, { tools })
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo') return send(id, { content: [{ type: 'text', text: String(args.text ?? '') }], isError: false })
    if (name === 'pid') return send(id, { content: [{ type: 'text', text: String(process.pid) }], isError: false })
    if (name === 'exit') {
      process.stderr.write('fixture stderr: exiting\\n')
      setTimeout(() => process.exit(3), 20)
      return
    }
    return sendError(id, -32602, 'Unknown tool')
  }
  return sendError(id, -32601, 'Method not found')
})
`

function createFixtureServer() {
  const directory = mkdtempSync(path.join(tmpdir(), 'lumina-mcp-service-'))
  const script = path.join(directory, 'fixture-server.mjs')
  writeFileSync(script, fixtureScript)
  return {
    id: 'fixture',
    name: 'Fixture',
    enabled: true,
    protocolMode: 'legacy' as const,
    transport: { type: 'stdio' as const, command: process.execPath, args: [script] },
  }
}

function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? []
  return content.map((part) => part.text ?? '').join('')
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const services: McpService[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop().catch(() => undefined)
})

describe('main-owned MCP service (stdio)', () => {
  it('starts a stdio server, lists its tools and calls one in-process', async () => {
    const events: McpStatusEvent[] = []
    const service = new McpService({ onStatus: (event) => events.push(event) })
    services.push(service)
    const config = createFixtureServer()

    await service.startServer(config)

    expect(service.getAvailableTools()).toHaveProperty('mcp__fixture__echo')
    expect(events.at(-1)).toEqual({ serverId: 'fixture', status: { state: 'running' } })
    const result = await service.callTool('mcp__fixture__echo', { text: 'hello' })
    expect(result).toMatchObject({ isError: false, content: [{ type: 'text', text: 'hello' }] })
  })

  it('moves the server to idle with an error when the child writes stderr and exits', async () => {
    const events: McpStatusEvent[] = []
    const service = new McpService({ onStatus: (event) => events.push(event) })
    services.push(service)
    await service.startServer(createFixtureServer())

    const result = await service.callTool('mcp__fixture__exit', {})
    expect(result).toMatchObject({ isError: true })

    await vi.waitFor(() => {
      const last = events.at(-1)
      expect(last?.serverId).toBe('fixture')
      expect(last?.status.state).toBe('idle')
      expect(last?.status.error).toBeTruthy()
    })
    expect(events.some((event) => event.status.state === 'idle' && event.status.error)).toBe(true)
    expect(Object.keys(service.getAvailableTools())).toEqual([])
  })

  it('stop closes the child process', async () => {
    const service = new McpService()
    services.push(service)
    await service.startServer(createFixtureServer())
    const pid = Number(resultText(await service.callTool('mcp__fixture__pid', {})))
    expect(pid).toBeGreaterThan(0)

    await service.stopServer('fixture')

    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5000 })
  })
})

type HttpFixtureMode = 'streamable' | 'sse' | 'unauthorized'

interface RecordedRpc {
  rpcMethod?: string
  authorization?: string
}

async function startHttpFixture(mode: HttpFixtureMode) {
  const rpcs: RecordedRpc[] = []
  const paths: string[] = []
  let events: ServerResponse | undefined
  const server: Server = createServer(async (request, response) => {
    paths.push((request.method ?? '') + ' ' + (request.url ?? ''))
    if (mode === 'unauthorized') {
      response
        .writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="fixture"' })
        .end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (request.method === 'GET') {
      if (mode !== 'sse') {
        response.writeHead(405).end()
        return
      }
      events = response
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: endpoint\ndata: /messages\n\n')
      return
    }
    if (request.method === 'DELETE') {
      response.writeHead(204).end()
      return
    }
    if (mode === 'sse' && request.url === '/mcp') {
      response.writeHead(404).end()
      return
    }
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) body += chunk
    const message = JSON.parse(body) as {
      id?: number
      method: string
      params?: { name?: string; arguments?: { text?: string } }
    }
    rpcs.push({ rpcMethod: message.method, authorization: request.headers.authorization })
    if (message.id === undefined) {
      response.writeHead(202).end()
      return
    }
    if (message.method === 'server/discover') {
      const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
      if (mode === 'sse') {
        events?.write('event: message\ndata: ' + reply + '\n\n')
        response.writeHead(202).end()
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(reply)
      }
      return
    }
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1.0.0' },
          }
        : message.method === 'tools/list'
          ? {
              tools: [
                {
                  name: 'echo',
                  description: 'Echo input',
                  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                },
              ],
            }
          : { content: [{ type: 'text', text: message.params?.arguments?.text ?? '' }] }
    const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
    if (mode === 'sse') {
      events?.write('event: message\ndata: ' + reply + '\n\n')
      response.writeHead(202).end()
    } else {
      response.writeHead(200, { 'content-type': 'application/json' }).end(reply)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture missing port')
  return {
    url: 'http://127.0.0.1:' + address.port + '/mcp',
    rpcs,
    paths,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('main-owned MCP service (HTTP)', () => {
  it('starts a streamable HTTP server with the main fetch and configured headers, then calls a tool in-process', async () => {
    const fixture = await startHttpFixture('streamable')
    let fetchCalls = 0
    const events: McpStatusEvent[] = []
    const service = new McpService({
      onStatus: (event) => events.push(event),
      fetch: (input, init) => {
        fetchCalls += 1
        return fetch(input, init)
      },
    })
    services.push(service)
    const config: MCPServerConfig = {
      id: 'remote',
      name: 'Remote',
      enabled: true,
      protocolMode: 'auto',
      transport: {
        type: 'http',
        url: fixture.url,
        headers: { Authorization: 'Bearer fixture-secret', 'X-Tenant': 'tenant-a' },
      },
    }
    try {
      await service.startServer(config)

      expect(service.serverState('remote')).toMatchObject({ running: true })
      expect(events.at(-1)).toEqual({ serverId: 'remote', status: { state: 'running' } })
      expect(service.getAvailableTools()).toHaveProperty('mcp__remote__echo')
      const result = await service.callTool('mcp__remote__echo', { text: 'hello over http' })
      expect(result).toMatchObject({ content: [{ type: 'text', text: 'hello over http' }] })
      expect(fetchCalls).toBeGreaterThan(0)
      expect(fixture.rpcs.map((rpc) => rpc.rpcMethod)).toContain('tools/call')
      // Every JSON-RPC request carried the configured headers from main.
      expect(fixture.rpcs.every((rpc) => rpc.authorization === 'Bearer fixture-secret')).toBe(true)
    } finally {
      await fixture.close()
    }
  })

  it('falls back to legacy SSE when streamable HTTP is unavailable and still calls a tool', async () => {
    const fixture = await startHttpFixture('sse')
    const service = new McpService()
    services.push(service)
    const config: MCPServerConfig = {
      id: 'remote-sse',
      name: 'Remote',
      enabled: true,
      protocolMode: 'auto',
      transport: { type: 'http', url: fixture.url },
    }
    try {
      await service.startServer(config)

      expect(service.serverState('remote-sse')).toMatchObject({ running: true })
      expect(service.getAvailableTools()).toHaveProperty('mcp__remote__echo')
      const result = await service.callTool('mcp__remote__echo', { text: 'hello over sse' })
      expect(result).toMatchObject({ content: [{ type: 'text', text: 'hello over sse' }] })
      expect(fixture.rpcs.some((rpc) => rpc.rpcMethod === 'tools/call')).toBe(true)
    } finally {
      await fixture.close()
    }
  })

  it('leaves an authorization-requiring HTTP server idle with an error, no tools and no secret in the error', async () => {
    const fixture = await startHttpFixture('unauthorized')
    const events: McpStatusEvent[] = []
    const service = new McpService({ onStatus: (event) => events.push(event) })
    services.push(service)
    const config: MCPServerConfig = {
      id: 'private',
      name: 'Private',
      enabled: true,
      protocolMode: 'auto',
      transport: {
        type: 'http',
        url: fixture.url,
        headers: { Authorization: 'Bearer fixture-secret' },
      },
    }
    try {
      await service.startServer(config)

      expect(service.serverState('private')).toMatchObject({ running: false })
      expect(Object.keys(service.getAvailableTools())).toEqual([])
      const last = events.at(-1)
      expect(last?.status.state).toBe('idle')
      expect(last?.status.error).toBeTruthy()
      expect(String(last?.status.error)).not.toContain('fixture-secret')
      // No interactive OAuth round trip or callback was attempted.
      expect(fixture.rpcs.length).toBe(0)
      expect(fixture.paths.every((requestPath) => requestPath.endsWith('/mcp'))).toBe(true)
    } finally {
      await fixture.close()
    }
  })
})
