import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { getModel } from '../../shared/models'
import { ApiError, BaseError, NetworkError } from '../../shared/models/errors'
import type { ModelInterface } from '../../shared/models/types'
import { assertAllowedNetworkUrl } from '../../shared/network-privacy'
import { createAfetch } from '../../shared/request/request'
import type { RemoteConfig, SessionSettings } from '../../shared/types'
import type { ApiRequestOptions, ModelDependencies } from '../../shared/types/adapters'
import { isSubscriptionUrl, subscriptionFetch } from '../chatgpt-subscription-electron'
import { desktopSessionFetch, mainFetch } from '../main-fetch'
import { getOAuthProvider } from '../oauth/registry'
import { desktopSettings, getConfig } from '../store-node'
import { sentry } from './sentry'

function requestOrigin(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'unknown'
  }
}

export async function createModelDependencies(
  useSettingsOAuth = desktopSettings.protectsCredentials
): Promise<ModelDependencies> {
  // Main-process platform info
  const platformInfo = {
    type: 'desktop',
    platform: process.platform,
    os: os.platform(),
    version: app.getVersion(),
  }

  const afetch = createAfetch(platformInfo)

  return {
    storage: {
      async saveImage(folder: string, dataUrl: string): Promise<string> {
        // Write the image to a temp file under /tmp
        const fileName = `chatbox_${folder}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.img`
        const filePath = path.join(os.tmpdir(), fileName)
        // Supports data URL or plain base64
        let base64Data = dataUrl
        if (base64Data.startsWith('data:')) {
          base64Data = base64Data.substring(base64Data.indexOf(',') + 1)
        }
        await fs.promises.writeFile(filePath, base64Data, 'base64')
        return filePath
      },
      async getImage(storageKey: string): Promise<string> {
        // Read the temp file content and return a data URL
        const base64Data = await fs.promises.readFile(storageKey, 'base64')
        // Try to infer mimeType, default image/png
        const mimeType = 'image/png'
        return `data:${mimeType};base64,${base64Data}`
      },
    },
    request: {
      fetchWithOptions: async (
        url: string,
        init?: RequestInit,
        options?: { retry?: number; parseChatboxRemoteError?: boolean }
      ): Promise<Response> => {
        return afetch(url, init, options)
      },
      // Parity with the renderer's utils/request.ts#doRequest: subscription routes
      // keep the main-owned subscription transport, the proxy branch rides the
      // Electron session network stack (the same path desktop direct requests use),
      // and the direct branch uses the default main stack. Both branches share the
      // retry and HTTP-error behavior below.
      async apiRequest(options: ApiRequestOptions): Promise<Response> {
        const { url, method = 'GET', headers, body, signal, retry = 3, useProxy = false } = options
        if (isSubscriptionUrl(url)) {
          return subscriptionFetch(url, {
            method,
            body,
            signal: signal as AbortSignal | undefined,
          })
        }
        assertAllowedNetworkUrl(url)
        const requestHeaders = new Headers(headers)
        if (!requestHeaders.has('Content-Type')) requestHeaders.set('Content-Type', 'application/json')
        const transport = useProxy ? desktopSessionFetch : mainFetch
        let requestError: BaseError | null = null
        for (let attempt = 0; attempt <= retry; attempt++) {
          try {
            const response = await transport(url, {
              method,
              headers: requestHeaders,
              body,
              signal: signal as RequestInit['signal'],
            })
            if (!response.ok) {
              const responseBody = await response.text().catch(() => null)
              // Upstream responses are reported as ApiError without retrying; the
              // renderer's doRequest treats them the same way.
              throw new ApiError(
                `Status Code ${response.status}`,
                responseBody ?? undefined,
                response.status,
                undefined,
                response.headers.get('retry-after') ?? undefined
              )
            }
            return response
          } catch (error) {
            if (error instanceof ApiError || (error instanceof Error && error.name === 'AbortError')) throw error
            requestError =
              error instanceof BaseError ? error : new NetworkError((error as Error).message, requestOrigin(url))
            if (attempt < retry) await new Promise((resolve) => setTimeout(resolve, 500))
          }
        }
        throw requestError ?? new Error('Unknown error')
      },
    },
    sentry,
    ...(useSettingsOAuth
      ? {
          platformType: 'desktop' as const,
          oauth: {
            async refreshCredential(id: string, admitted: import('@shared/oauth').OAuthCredentials) {
              const provider = getOAuthProvider(id)
              if (!provider) throw new Error('Provider OAuth is unavailable.')
              return desktopSettings.refreshOAuth(id, (credential) => provider.refreshToken(credential), admitted)
            },
            persistCredential() {},
            clearCredential(id: string) {
              desktopSettings.signOutOAuth(id)
            },
          },
        }
      : {}),
    getRemoteConfig: (): RemoteConfig => {
      // Vendor remote config is disabled in Lumina. Mirror the renderer's
      // packages/remote.ts#getRemoteConfig stub so shared model code sees the
      // same shape on both hosts without a network round trip.
      return { setting_chatboxai_first: false } as RemoteConfig
    },
  }
}

export async function createModel(
  settings: SessionSettings,
  globalSettings = desktopSettings.readForOperation().settings
): Promise<ModelInterface> {
  const config = getConfig()
  const dependencies = await createModelDependencies()
  return getModel(settings, globalSettings, config, dependencies)
}
