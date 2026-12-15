// Slice 7g pass 1: main-owned MCP service against a fixture stdio server.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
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
