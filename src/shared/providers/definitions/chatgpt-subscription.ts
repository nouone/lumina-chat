import {
  subscriptionModels,
  subscriptionProviderId,
  subscriptionTransport,
} from '../../oauth/chatgpt-subscription-shared'
import { ModelProviderType } from '../../types'
import { defineProvider } from '../registry'
import OpenAIResponses from './models/openai-responses'

class SubscriptionResponses extends OpenAIResponses {
  public name = 'ChatGPT Subscription'

  override listModels() {
    return this.dependencies.request
      .apiRequest({ url: `${subscriptionTransport}/models`, useProxy: true, retry: 0 })
      .then(async (response) => {
        if (!response.ok) throw new Error(`ChatGPT model discovery failed (HTTP ${response.status}).`)
        return subscriptionModels(await response.json())
      })
  }
}

export const chatgptSubscriptionProvider = defineProvider({
  id: subscriptionProviderId,
  name: 'ChatGPT Subscription',
  type: ModelProviderType.OpenAIResponses,
  platforms: ['desktop'],
  modelListSource: 'provider-only',
  defaultSettings: { models: [] },
  createModel: ({ model, dependencies }) =>
    new SubscriptionResponses(
      {
        apiKey: 'local-subscription',
        apiHost: subscriptionTransport,
        apiPath: '/responses',
        model: { ...model, providerId: subscriptionProviderId },
        stream: true,
        skipHostNormalization: true,
        customFetch: (_input, init) =>
          dependencies.request.apiRequest({
            url: `${subscriptionTransport}/responses`,
            method: 'POST',
            body: init?.body,
            signal: init?.signal ?? undefined,
            retry: 0,
            useProxy: true,
          }),
      },
      dependencies
    ),
})
