import { app, ipcMain, safeStorage, shell, type WebContents } from 'electron'
import { join } from 'node:path'
import {
  subscriptionChannels,
  subscriptionResponseBody,
  subscriptionTransport,
} from '../shared/oauth/chatgpt-subscription-shared'
import { protectSubscriptionResponse } from './chatgpt-subscription-stream'
import { ChatGPTSubscription } from './chatgpt-subscription'

let client: ChatGPTSubscription | undefined

function subscription() {
  return (client ??= new ChatGPTSubscription(
    join(app.getPath('userData'), 'chatgpt-subscription'),
    {
      isAvailable: () =>
        safeStorage.isEncryptionAvailable() &&
        (process.platform !== 'linux' ||
          ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())),
      encrypt: (value) => safeStorage.encryptString(value),
      decrypt: (value) => safeStorage.decryptString(value),
    },
    (url) => shell.openExternal(url)
  ))
}

export function registerSubscriptionHandlers(owner: () => WebContents | undefined) {
  const handlers = {
    [subscriptionChannels.status]: () => subscription().status(),
    [subscriptionChannels.signIn]: () => subscription().signIn(),
    [subscriptionChannels.signOut]: () => subscription().signOut(),
  }
  for (const [channel, handle] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event) => {
      if (event.sender !== owner() || event.senderFrame !== event.sender.mainFrame)
        throw new Error('ChatGPT settings require the Lumina desktop window.')
      return handle()
    })
  }
}

export function isSubscriptionUrl(url: string) {
  return url.startsWith(`${subscriptionTransport}/`)
}

export async function subscriptionFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const signal = init.signal ?? undefined
  if (url === `${subscriptionTransport}/models` && (!init.method || init.method === 'GET')) {
    return protectSubscriptionResponse(await subscription().request('models', undefined, signal), false)
  }
  if (url === `${subscriptionTransport}/responses` && init.method === 'POST' && typeof init.body === 'string') {
    return protectSubscriptionResponse(
      await subscription().request('responses', subscriptionResponseBody(init.body), signal),
      true
    )
  }
  throw new Error('Invalid ChatGPT Subscription request.')
}
