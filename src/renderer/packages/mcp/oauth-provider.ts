import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client'
import type { McpOAuthState } from '@shared/mcp-secrets'
import { type MCPAuthorizationCallback, OAuthIpcChannels } from '@shared/oauth'
import { t } from 'i18next'
import platform from '@/platform'
import { cachedMcpOAuthState, type McpOAuthPatch, writeMcpOAuthPatch } from './secrets'

// Fixed loopback port: it is part of the redirect_uri registered with every authorization server,
// so changing it invalidates existing dynamic client registrations.
export const MCP_OAUTH_CALLBACK_PORT = 1456
const REDIRECT_URL = `http://127.0.0.1:${MCP_OAUTH_CALLBACK_PORT}/callback`

/**
 * OAuth client for one MCP server. The SDK drives discovery, dynamic client registration,
 * PKCE and token refresh. OAuth state is owned by the main-only secret store (writes go
 * through service commands that never echo values); this client keeps the values it
 * wrote for the lifetime of the session and bridges the browser round trip.
 */

export class MCPOAuthProvider implements OAuthClientProvider {
  private pendingCallback?: Promise<MCPAuthorizationCallback>

  /**
   * @param interactive Whether a browser round trip may be started. App bootstrap connects
   * non-interactively so a server whose tokens are missing or revoked reports "authorization
   * required" instead of opening the browser on every launch.
   */
  constructor(
    private readonly serverId: string,
    private readonly interactive = true
  ) {}

  get redirectUrl() {
    return REDIRECT_URL
  }

  // Client ID Metadata Document (SEP-991): the SDK uses this URL as client_id when the
  // authorization server advertises client_id_metadata_document_supported, and falls back
  // to dynamic client registration otherwise. The hosted document must mirror clientMetadata.
  readonly clientMetadataUrl = 'https://chatboxai.app/.well-known/oauth-client'

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Lumina Chat',
      client_uri: 'https://chatboxai.app',
      redirect_uris: [REDIRECT_URL],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }

  private get stored(): McpOAuthState | undefined {
    return cachedMcpOAuthState(this.serverId)
  }

  private update(patch: McpOAuthPatch) {
    writeMcpOAuthPatch(this.serverId, patch)
  }

  clientInformation() {
    return this.stored?.clientInformation as StoredOAuthClientInformation | undefined
  }

  saveClientInformation(clientInformation: StoredOAuthClientInformation) {
    this.update({ clientInformation: clientInformation as unknown as Record<string, unknown> })
  }

  tokens() {
    return this.stored?.tokens as StoredOAuthTokens | undefined
  }

  saveTokens(tokens: StoredOAuthTokens) {
    this.update({ tokens: tokens as unknown as Record<string, unknown> })
  }

  codeVerifier() {
    const codeVerifier = this.stored?.codeVerifier
    if (!codeVerifier) {
      throw new Error('No PKCE code verifier saved for this MCP server')
    }
    return codeVerifier
  }

  saveCodeVerifier(codeVerifier: string) {
    this.update({ codeVerifier })
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'discovery') {
      return
    }
    const cleared: McpOAuthPatch =
      scope === 'all'
        ? { clientInformation: null, tokens: null, codeVerifier: null }
        : scope === 'client'
          ? { clientInformation: null }
          : scope === 'tokens'
            ? { tokens: null }
            : { codeVerifier: null }
    this.update(cleared)
  }

  async redirectToAuthorization(authorizationUrl: URL) {
    if (!this.interactive) {
      throw new Error(t('Authorization required. Open this server in MCP settings and click Connect to sign in.')!)
    }
    // Start listening before the browser opens so the redirect can never race the server.
    this.pendingCallback = window.electronAPI.invoke(OAuthIpcChannels.MCP_WAIT_CALLBACK, MCP_OAUTH_CALLBACK_PORT)
    await platform.openLink(authorizationUrl.toString())
  }

  /** Resolves with the redirect parameters once the user finishes in the browser; undefined if no redirect was started. */
  waitForAuthorizationCallback(): Promise<MCPAuthorizationCallback> | undefined {
    const pending = this.pendingCallback
    this.pendingCallback = undefined
    return pending
  }
}
