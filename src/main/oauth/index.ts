import type {
  DeviceFlowStartResult,
  OAuthCredentials,
  OAuthProviderInfo,
  OAuthResult,
  OAuthStartResult,
} from '@shared/oauth'
import { OAuthIpcChannels } from '@shared/oauth'
import { ipcMain, shell, type WebContents } from 'electron'
import type { DesktopSettingsAuthority } from '../desktop-settings'
import log from 'electron-log/main'
import { createCallbackServer } from './callback-server'
import { anthropicOAuthProvider } from './providers/anthropic'
import { githubCopilotOAuthProvider } from './providers/github-copilot'
import { minimaxCnOAuthProvider, minimaxOAuthProvider } from './providers/minimax'
import { openaiOAuthProvider } from './providers/openai'
import { qwenPortalOAuthProvider } from './providers/qwen'
import { getOAuthProvider, getRegisteredOAuthProviders, registerOAuthProvider } from './registry'

// Register built-in OAuth providers
registerOAuthProvider(anthropicOAuthProvider)
registerOAuthProvider(githubCopilotOAuthProvider)
registerOAuthProvider(minimaxOAuthProvider)
registerOAuthProvider(minimaxCnOAuthProvider)
registerOAuthProvider(openaiOAuthProvider)
registerOAuthProvider(qwenPortalOAuthProvider)

// Track active OAuth flows so they can be cancelled
const activeFlows = new Map<string, AbortController>()

function startFlow(providerId: string): AbortSignal {
  // Cancel any existing flow for this provider
  cancelFlow(providerId)
  const controller = new AbortController()
  activeFlows.set(providerId, controller)
  return controller.signal
}

function cancelFlow(providerId: string): void {
  const existing = activeFlows.get(providerId)
  if (existing) {
    existing.abort()
    activeFlows.delete(providerId)
  }
}

function finishFlow(providerId: string): void {
  activeFlows.delete(providerId)
}

function parseRefreshCredentials(credentialsJson: string): OAuthCredentials {
  const parsed: unknown = JSON.parse(credentialsJson)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid OAuth credentials payload')
  }

  const credentials = parsed as Record<string, unknown>
  if (typeof credentials.accessToken !== 'string' || credentials.accessToken.length === 0) {
    throw new Error('OAuth credentials must include a non-empty accessToken')
  }

  if (credentials.refreshToken !== undefined && typeof credentials.refreshToken !== 'string') {
    throw new Error('OAuth refreshToken must be a string when provided')
  }

  if (credentials.expiresAt !== undefined && typeof credentials.expiresAt !== 'number') {
    throw new Error('OAuth expiresAt must be a number when provided')
  }

  if (
    credentials.extra !== undefined &&
    (!credentials.extra || typeof credentials.extra !== 'object' || Array.isArray(credentials.extra))
  ) {
    throw new Error('OAuth extra must be an object when provided')
  }

  return {
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    expiresAt: credentials.expiresAt,
    extra: credentials.extra as Record<string, unknown> | undefined,
  }
}

/** Main-owned flow state binds the result to the credential generation observed on start. */
function registerProtectedProviderFlows(authority: DesktopSettingsAuthority, getOwner: () => WebContents | undefined) {
  const pending = new Map<string, { generation: string; controller: AbortController; finishing?: boolean }>()
  const start = (id: string) => {
    pending.get(id)?.controller.abort()
    const flow: { generation: string; controller: AbortController; finishing?: boolean } = {
      generation: authority.oauthGeneration(id),
      controller: new AbortController(),
    }
    pending.set(id, flow)
    return flow
  }

  const channels = OAuthIpcChannels
  for (const channel of [
    channels.GET_SUPPORTED_PROVIDERS,
    channels.CANCEL,
    channels.LOGIN,
    channels.START_LOGIN,
    channels.EXCHANGE_CODE,
    channels.START_DEVICE_FLOW,
    channels.WAIT_DEVICE_TOKEN,
    channels.REFRESH,
    channels.STATUS,
    channels.SIGN_OUT,
  ]) {
    ipcMain.handle(channel, async (event, id: string, code?: string) => {
      const owner = getOwner()
      if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
        throw new Error('OAuth requires the main application window.')
      }
      if (channel === channels.GET_SUPPORTED_PROVIDERS) {
        return JSON.stringify(
          getRegisteredOAuthProviders().map(({ providerId, name, kind }) => ({
            providerId,
            name,
            flowType: kind,
          }))
        )
      }
      const provider = typeof id === 'string' ? getOAuthProvider(id) : undefined
      if (!provider) return JSON.stringify({ success: false, error: 'Provider OAuth is unavailable.' })
      let flow
      try {
        if (channel === channels.CANCEL || channel === channels.SIGN_OUT) {
          pending.get(id)?.controller.abort()
          pending.delete(id)
          if (channel === channels.SIGN_OUT) authority.signOutOAuth(id)
          return JSON.stringify({
            success: true,
            ...(channel === channels.SIGN_OUT ? { local: 'cleared', remote: 'unsupported' } : {}),
          })
        }
        if (channel === channels.STATUS) {
          const snapshot = authority.read()
          return JSON.stringify({
            success: true,
            signedIn: snapshot.credentials?.[id]?.oauth ?? false,
            credentialProblem: snapshot.credentialProblem,
          })
        }
        if (channel === channels.REFRESH) {
          await authority.refreshOAuth(id, (credential) => provider.refreshToken(credential))
          return JSON.stringify({ success: true })
        }
        if (channel === channels.START_LOGIN && provider.kind === 'code-paste') {
          flow = start(id)
          const { authUrl } = await provider.startLogin()
          if (pending.get(id) !== flow) throw new Error()
          return JSON.stringify({ success: true, authUrl, instructions: provider.codeInputMessage })
        }
        if (channel === channels.START_DEVICE_FLOW && provider.kind === 'device-code') {
          flow = start(id)
          const { userCode, verificationUri } = await provider.startDeviceFlow()
          if (pending.get(id) !== flow) throw new Error()
          return JSON.stringify({ success: true, userCode, verificationUri })
        }
        let exchange: Promise<OAuthCredentials>
        if (channel === channels.LOGIN && provider.kind === 'callback') {
          flow = start(id)
          flow.finishing = true
          exchange = provider.login({
            signal: flow.controller.signal,
            openUrl: async (url) => {
              await shell.openExternal(url)
            },
          })
        } else {
          const previous = pending.get(id)
          if (!previous || previous.controller.signal.aborted || previous.finishing) {
            return JSON.stringify({ success: false, error: 'Provider authorization is not awaiting a response.' })
          }
          flow = previous
          flow.finishing = true
          if (channel === channels.EXCHANGE_CODE && provider.kind === 'code-paste' && typeof code === 'string') {
            exchange = provider.exchangeCode(code)
          } else if (channel === channels.WAIT_DEVICE_TOKEN && provider.kind === 'device-code') {
            exchange = provider.waitForToken(flow.controller.signal)
          } else {
            throw new Error()
          }
        }
        const credential = await exchange
        if (pending.get(id) !== flow || flow.controller.signal.aborted) throw new Error()
        authority.completeOAuth(id, flow.generation, credential)
        pending.delete(id)
        return JSON.stringify({ success: true })
      } catch {
        if (flow && pending.get(id) === flow) {
          flow.controller.abort()
          pending.delete(id)
        }
        return JSON.stringify({ success: false, error: 'Provider authorization could not be completed.' })
      }
    })
  }
}

/**
 * Register all OAuth IPC handlers.
 * Call this once during app startup in main.ts.
 */
export function registerOAuthHandlers(
  authority?: DesktopSettingsAuthority,
  getOwner: () => WebContents | undefined = () => undefined
): void {
  if (authority?.protectsCredentials) registerProtectedProviderFlows(authority, getOwner)
  else registerLegacyProviderFlows()
  registerMcpCallback()
}

function registerLegacyProviderFlows() {
  // Return list of providers with their flow type info
  ipcMain.handle(OAuthIpcChannels.GET_SUPPORTED_PROVIDERS, (): string => {
    const providers: OAuthProviderInfo[] = getRegisteredOAuthProviders().map((p) => ({
      providerId: p.providerId,
      name: p.name,
      flowType: p.kind,
    }))
    return JSON.stringify(providers)
  })

  // Cancel an active OAuth flow
  ipcMain.handle(OAuthIpcChannels.CANCEL, (_event, providerId: string): string => {
    log.info(`[OAuth] Cancelling flow for provider: ${providerId}`)
    cancelFlow(providerId)
    return JSON.stringify({ success: true } satisfies OAuthResult)
  })

  // Single-step login for callback-server providers (OpenAI)
  ipcMain.handle(OAuthIpcChannels.LOGIN, async (_event, providerId: string): Promise<string> => {
    const provider = getOAuthProvider(providerId)
    if (!provider || provider.kind !== 'callback') {
      return JSON.stringify({
        success: false,
        error: `No callback OAuth provider found for: ${providerId}`,
      } satisfies OAuthResult)
    }

    const signal = startFlow(providerId)

    try {
      log.info(`[OAuth] Starting callback login for provider: ${providerId}`)
      const credentials = await provider.login({
        openUrl: async (url) => {
          await shell.openExternal(url)
        },
        signal,
      })
      log.info(`[OAuth] Login successful for provider: ${providerId}`)
      return JSON.stringify({ success: true, credentials } satisfies OAuthResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (signal.aborted) {
        log.info(`[OAuth] Login cancelled for provider: ${providerId}`)
        return JSON.stringify({ success: false, error: 'Login cancelled' } satisfies OAuthResult)
      }
      log.error(`[OAuth] Login failed for provider: ${providerId}`, error)
      return JSON.stringify({ success: false, error: message } satisfies OAuthResult)
    } finally {
      finishFlow(providerId)
    }
  })

  // Step 1 for code-paste providers (Anthropic): get auth URL
  ipcMain.handle(OAuthIpcChannels.START_LOGIN, async (_event, providerId: string): Promise<string> => {
    const provider = getOAuthProvider(providerId)
    if (!provider || provider.kind !== 'code-paste') {
      return JSON.stringify({
        success: false,
        error: `No code-paste OAuth provider found for: ${providerId}`,
      } satisfies OAuthStartResult)
    }

    try {
      log.info(`[OAuth] Starting code-paste login for provider: ${providerId}`)
      const { authUrl } = await provider.startLogin()
      return JSON.stringify({
        success: true,
        authUrl,
        instructions: provider.codeInputMessage,
      } satisfies OAuthStartResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`[OAuth] Start login failed for provider: ${providerId}`, error)
      return JSON.stringify({ success: false, error: message } satisfies OAuthStartResult)
    }
  })

  // Step 2 for code-paste providers (Anthropic): exchange code for tokens
  ipcMain.handle(OAuthIpcChannels.EXCHANGE_CODE, async (_event, providerId: string, code: string): Promise<string> => {
    const provider = getOAuthProvider(providerId)
    if (!provider || provider.kind !== 'code-paste') {
      return JSON.stringify({
        success: false,
        error: `No code-paste OAuth provider found for: ${providerId}`,
      } satisfies OAuthResult)
    }

    try {
      log.info(`[OAuth] Exchanging code for provider: ${providerId}`)
      const credentials = await provider.exchangeCode(code)
      log.info(`[OAuth] Code exchange successful for provider: ${providerId}`)
      return JSON.stringify({ success: true, credentials } satisfies OAuthResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`[OAuth] Code exchange failed for provider: ${providerId}`, error)
      return JSON.stringify({ success: false, error: message } satisfies OAuthResult)
    }
  })

  // Step 1 for device-code providers (GitHub Copilot): start flow
  ipcMain.handle(OAuthIpcChannels.START_DEVICE_FLOW, async (_event, providerId: string): Promise<string> => {
    const provider = getOAuthProvider(providerId)
    if (!provider || provider.kind !== 'device-code') {
      return JSON.stringify({
        success: false,
        error: `No device-code OAuth provider found for: ${providerId}`,
      } satisfies DeviceFlowStartResult)
    }

    try {
      log.info(`[OAuth] Starting device flow for provider: ${providerId}`)
      const { userCode, verificationUri } = await provider.startDeviceFlow()
      // Prepare abort signal for the wait phase
      startFlow(providerId)
      return JSON.stringify({ success: true, userCode, verificationUri } satisfies DeviceFlowStartResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`[OAuth] Device flow start failed for provider: ${providerId}`, error)
      return JSON.stringify({ success: false, error: message } satisfies DeviceFlowStartResult)
    }
  })

  // Step 2 for device-code providers (GitHub Copilot): wait for token
  ipcMain.handle(OAuthIpcChannels.WAIT_DEVICE_TOKEN, async (_event, providerId: string): Promise<string> => {
    const provider = getOAuthProvider(providerId)
    if (!provider || provider.kind !== 'device-code') {
      return JSON.stringify({
        success: false,
        error: `No device-code OAuth provider found for: ${providerId}`,
      } satisfies OAuthResult)
    }

    const controller = activeFlows.get(providerId)
    if (!controller) {
      log.info(`[OAuth] Device flow already cancelled for provider: ${providerId}`)
      return JSON.stringify({ success: false, error: 'Login cancelled' } satisfies OAuthResult)
    }

    const signal = controller.signal

    try {
      log.info(`[OAuth] Waiting for device token for provider: ${providerId}`)
      const credentials = await provider.waitForToken(signal)
      log.info(`[OAuth] Device token obtained for provider: ${providerId}`)
      return JSON.stringify({ success: true, credentials } satisfies OAuthResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (signal?.aborted) {
        log.info(`[OAuth] Device flow cancelled for provider: ${providerId}`)
        return JSON.stringify({ success: false, error: 'Login cancelled' } satisfies OAuthResult)
      }
      log.error(`[OAuth] Device token wait failed for provider: ${providerId}`, error)
      return JSON.stringify({ success: false, error: message } satisfies OAuthResult)
    } finally {
      finishFlow(providerId)
    }
  })

  // Refresh token (works for all flow types)
  ipcMain.handle(
    OAuthIpcChannels.REFRESH,
    async (_event, providerId: string, credentialsJson: string): Promise<string> => {
      const provider = getOAuthProvider(providerId)
      if (!provider) {
        return JSON.stringify({
          success: false,
          error: `No OAuth provider found for: ${providerId}`,
        } satisfies OAuthResult)
      }

      try {
        const credentials = parseRefreshCredentials(credentialsJson)
        log.info(`[OAuth] Refreshing token for provider: ${providerId}`)
        const newCredentials = await provider.refreshToken(credentials)
        log.info(`[OAuth] Token refreshed for provider: ${providerId}`)
        return JSON.stringify({ success: true, credentials: newCredentials } satisfies OAuthResult)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log.error(`[OAuth] Token refresh failed for provider: ${providerId}`, error)
        return JSON.stringify({ success: false, error: message } satisfies OAuthResult)
      }
    }
  )
}

function registerMcpCallback() {
  // MCP servers run their OAuth flow in the renderer; main only owns the loopback port that
  // receives the browser redirect. A new wait replaces any pending one so retries never hit EADDRINUSE.
  let mcpCallbackFlow: AbortController | null = null
  ipcMain.handle(OAuthIpcChannels.MCP_WAIT_CALLBACK, async (_event, port: number) => {
    mcpCallbackFlow?.abort()
    await new Promise((resolve) => setImmediate(resolve))
    const controller = new AbortController()
    mcpCallbackFlow = controller
    try {
      log.info(`[OAuth] Waiting for MCP authorization callback on port ${port}`)
      const { code, iss } = await createCallbackServer(port, controller.signal).promise
      return { code, iss }
    } finally {
      if (mcpCallbackFlow === controller) {
        mcpCallbackFlow = null
      }
    }
  })

  log.info('[OAuth] IPC handlers registered')
}
