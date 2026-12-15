// Slice 7g pass 2: main-owned MCP secret contract. Main stores env, headers and
// OAuth state; renderer reads and changed events carry names and status only.
import { z } from 'zod'

/** Push channel for main-owned MCP service status events (pass 1+). */
export const MCP_SERVICE_STATUS = 'mcp:service:status'

export const MCP_SECRETS = {
  read: 'mcp:secrets:read',
  update: 'mcp:secrets:update',
  delete: 'mcp:secrets:delete',
  changed: 'mcp:secrets:changed',
} as const

export const McpOAuthStatusSchema = z.enum(['none', 'registered', 'authorized'])
export type McpOAuthStatus = z.infer<typeof McpOAuthStatusSchema>

/** Redacted per-server secret view: presence, names and status only, never values. */
export const McpSecretSummarySchema = z.object({
  serverId: z.string(),
  revision: z.number().int().nonnegative(),
  hasEnv: z.boolean(),
  hasHeaders: z.boolean(),
  envNames: z.array(z.string()),
  headerNames: z.array(z.string()),
  oauthStatus: McpOAuthStatusSchema,
})
export type McpSecretSummary = z.infer<typeof McpSecretSummarySchema>

const SecretMapSchema = z.record(z.string(), z.string())

/** Patch semantics: undefined leaves a field unchanged, null clears it. */
export const McpSecretUpdateSchema = z
  .object({
    serverId: z.string().trim().min(1).max(256),
    env: SecretMapSchema.nullable().optional(),
    headers: SecretMapSchema.nullable().optional(),
    oauth: z
      .object({
        clientInformation: z.record(z.string(), z.unknown()).nullable().optional(),
        tokens: z.record(z.string(), z.unknown()).nullable().optional(),
        codeVerifier: z.string().nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
export type McpSecretUpdate = z.infer<typeof McpSecretUpdateSchema>

/** Per-server OAuth state held only by main; payload shapes are opaque to the host. */
export interface McpOAuthState {
  clientInformation?: Record<string, unknown>
  tokens?: Record<string, unknown>
  codeVerifier?: string
}

/** Push event: the server's redacted summary after a write (summary null after delete). */
export interface McpSecretsChangedEvent {
  serverId: string
  summary: McpSecretSummary | null
}
