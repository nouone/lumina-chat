// Shared main-process stdio MCP transport helpers: the shell environment merge and
// stderr capture used by both the legacy IPC proxy and the main-owned McpService.

import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js'
import chardet from 'chardet'
import iconv from 'iconv-lite'
import { isEmpty } from 'lodash'
import { getLogger } from '../util'
import { shellEnv } from './shell-env'

const logger = getLogger('mcp:stdio-transport')

export async function enhanceStdioEnv(configEnv?: Record<string, string>) {
  let env = await shellEnv().catch((err) => {
    logger.error('shell-env', err)
    return {}
  })
  if (configEnv) {
    env = { ...env, ...configEnv }
  }
  return isEmpty(env) ? undefined : env
}

/** Buffers decoded stderr for error reporting; returns a getter for the accumulated text. */
export function attachStderrCapture(transport: Pick<StdioClientTransport, 'stderr'>): () => string {
  let stderrMessage = ''
  transport.stderr?.addListener('data', (data: Buffer) => {
    const encoding = chardet.detect(new Uint8Array(data))
    const text = iconv.decode(data, encoding || 'utf-8')
    logger.debug('mcp stderr', text)
    stderrMessage += text
  })
  return () => stderrMessage
}

/** Spawns a stdio MCP server directly in main with the merged environment. */
export async function createDirectStdioTransport(params: {
  command: string
  args?: string[]
  env?: Record<string, string>
}): Promise<{ transport: StdioClientTransport; stderr: () => string }> {
  const env = await enhanceStdioEnv(params.env)
  const transport = new StdioClientTransport({
    command: params.command,
    args: params.args ?? [],
    env,
    stderr: 'pipe',
  })
  const stderr = attachStderrCapture(transport)
  return { transport, stderr }
}

export type StdioTransportParameters = StdioServerParameters
