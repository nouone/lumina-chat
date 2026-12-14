import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getModel } from '../../shared/models'
import type { ModelInterface } from '../../shared/models/types'
import { createAfetch } from '../../shared/request/request'
import type { SessionSettings } from '../../shared/types'
import type { ApiRequestOptions, ModelDependencies } from '../../shared/types/adapters'
import { desktopSettings, getConfig } from '../store-node'
import { getOAuthProvider } from '../oauth/registry'
import { isSubscriptionUrl, subscriptionFetch } from '../chatgpt-subscription-electron'
import { sentry } from './sentry'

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
      async apiRequest(options: ApiRequestOptions) {
        if (isSubscriptionUrl(options.url)) {
          return subscriptionFetch(options.url, {
            method: options.method,
            body: options.body,
            signal: options.signal as AbortSignal | undefined,
          })
        }
        const response = await fetch(options.url, {
          method: options.method || 'GET',
          headers: options.headers,
          body: options.body,
          signal: options.signal as RequestInit['signal'],
        })
        return response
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
    getRemoteConfig: () => {
      // Main-process remote config, not needed for now
      throw new Error('Not implemented')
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
