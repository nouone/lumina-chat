// Slice 7g pass 2: main-only MCP secret store. env, headers and OAuth state live
// encrypted beside the provider credential store, keyed by server id with a
// per-server revision counter. Only main reads values; callers get summaries.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type McpOAuthStatus,
  type McpSecretSummary,
  type McpSecretUpdate,
  McpSecretUpdateSchema,
} from '@shared/mcp-secrets'
import { z } from 'zod'
import { type CredentialEncryption, replaceFile } from '../desktop-credential-store'

const OAuthSecretsSchema = z.object({
  clientInformation: z.record(z.string(), z.unknown()).optional(),
  tokens: z.record(z.string(), z.unknown()).optional(),
  codeVerifier: z.string().optional(),
})
export type McpOAuthSecrets = z.infer<typeof OAuthSecretsSchema>

const ServerSecretsSchema = z.object({
  revision: z.number().int().nonnegative(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: OAuthSecretsSchema.optional(),
})
export type McpServerSecrets = z.infer<typeof ServerSecretsSchema>

const StoreFileSchema = z.object({
  servers: z.record(z.string(), ServerSecretsSchema),
})
type StoreFile = z.infer<typeof StoreFileSchema>

function normalizeMap(value: Record<string, string> | null | undefined): Record<string, string> | undefined {
  if (value === null || value === undefined) return undefined
  const entries = Object.entries(value).filter(([key]) => key.trim().length > 0)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function oauthStatus(oauth: McpOAuthSecrets | undefined): McpOAuthStatus {
  if (oauth?.tokens && Object.keys(oauth.tokens).length > 0) return 'authorized'
  if (oauth?.clientInformation && Object.keys(oauth.clientInformation).length > 0) return 'registered'
  return 'none'
}

function summarize(serverId: string, server: McpServerSecrets | undefined): McpSecretSummary {
  const env = server?.env ?? {}
  const headers = server?.headers ?? {}
  const envNames = Object.keys(env).sort()
  const headerNames = Object.keys(headers).sort()
  return {
    serverId,
    revision: server?.revision ?? 0,
    hasEnv: envNames.length > 0,
    hasHeaders: headerNames.length > 0,
    envNames,
    headerNames,
    oauthStatus: oauthStatus(server?.oauth),
  }
}

export class McpSecretStore {
  private readonly live: string

  constructor(
    directory: string,
    private readonly encryption: CredentialEncryption
  ) {
    this.live = join(directory, 'mcp-server-secrets')
  }

  private load(): StoreFile {
    let bytes: Buffer
    try {
      bytes = readFileSync(this.live)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { servers: {} }
      throw error
    }
    if (!this.encryption.isAvailable()) throw new Error('MCP secret store is unavailable.')
    try {
      return StoreFileSchema.parse(JSON.parse(this.encryption.decrypt(bytes)))
    } catch {
      throw new Error('MCP secret store could not be read.')
    }
  }

  private save(data: StoreFile): void {
    if (!this.encryption.isAvailable()) throw new Error('MCP secret store is unavailable.')
    replaceFile(this.live, this.encryption.encrypt(JSON.stringify(data)))
  }

  /** Redacted summaries for every server; never contains env, header or token values. */
  list(): McpSecretSummary[] {
    const data = this.load()
    return Object.keys(data.servers)
      .sort()
      .map((serverId) => summarize(serverId, data.servers[serverId]))
  }

  get(serverId: string): McpSecretSummary {
    return summarize(serverId, this.load().servers[serverId])
  }

  /** Main-only full read (spawning transports, OAuth clients). Never crosses IPC. */
  readServerSecrets(serverId: string): McpServerSecrets | undefined {
    return this.load().servers[serverId]
  }

  /** Applies a write command; returns only the redacted summary. */
  update(raw: unknown): McpSecretSummary {
    const command: McpSecretUpdate = McpSecretUpdateSchema.parse(raw)
    const data = this.load()
    const previous = data.servers[command.serverId]
    const next: McpServerSecrets = {
      revision: (previous?.revision ?? 0) + 1,
      ...(previous?.env !== undefined ? { env: previous.env } : {}),
      ...(previous?.headers !== undefined ? { headers: previous.headers } : {}),
      ...(previous?.oauth !== undefined ? { oauth: previous.oauth } : {}),
    }
    if (command.env !== undefined) {
      const env = normalizeMap(command.env)
      if (env) next.env = env
      else delete next.env
    }
    if (command.headers !== undefined) {
      const headers = normalizeMap(command.headers)
      if (headers) next.headers = headers
      else delete next.headers
    }
    if (command.oauth !== undefined) {
      const oauth: McpOAuthSecrets = { ...previous?.oauth }
      const { clientInformation, tokens, codeVerifier } = command.oauth
      if (clientInformation !== undefined) {
        if (clientInformation === null) delete oauth.clientInformation
        else oauth.clientInformation = clientInformation
      }
      if (tokens !== undefined) {
        if (tokens === null) delete oauth.tokens
        else oauth.tokens = tokens
      }
      if (codeVerifier !== undefined) {
        if (codeVerifier === null) delete oauth.codeVerifier
        else oauth.codeVerifier = codeVerifier
      }
      if (Object.keys(oauth).length > 0) next.oauth = oauth
      else delete next.oauth
    }
    data.servers[command.serverId] = next
    this.save(data)
    return summarize(command.serverId, next)
  }

  /** Removes a server's secrets; returns its last summary, or null when none existed. */
  remove(serverId: string): McpSecretSummary | null {
    const data = this.load()
    const previous = data.servers[serverId]
    if (!previous) return null
    delete data.servers[serverId]
    this.save(data)
    return summarize(serverId, previous)
  }
}
