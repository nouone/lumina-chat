import { setTimeout } from 'node:timers/promises'
import { createModelDependencies } from './adapters'
import { isSubscriptionUrl } from './chatgpt-subscription-electron'
import { desktopSessionFetch, mainFetch } from './main-fetch'

export async function createDiscoveryDependencies() {
  const dependencies = await createModelDependencies(true)
  const apiRequest = dependencies.request.apiRequest
  dependencies.request.apiRequest = async (options) => {
    if (isSubscriptionUrl(options.url)) return apiRequest(options)

    const headers = new Headers(options.headers)
    headers.set('Content-Type', 'application/json')
    const request = {
      method: options.method || 'GET',
      headers,
      body: options.body,
      signal: options.signal as AbortSignal | undefined,
    }
    const fetchModels = options.useProxy ? desktopSessionFetch : mainFetch
    const retries = options.retry ?? 3
    for (let attempt = 0; ; attempt++) {
      const response = await fetchModels(options.url, request).catch(async (error: unknown) => {
        if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError') || attempt >= retries) {
          throw new Error('The provider could not be reached for model discovery.')
        }
        await setTimeout(500)
        return undefined
      })
      if (response) {
        if (!response.ok) throw new Error('The provider rejected model discovery.')
        return response
      }
    }
  }
  return dependencies
}
