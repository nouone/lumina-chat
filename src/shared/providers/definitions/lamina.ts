import { ModelProviderEnum, ModelProviderType } from '../../types'
import { defineProvider } from '../registry'
import { LOCAL_ENGINE_API_HOSTS } from '../local-engine-defaults'
import LocalEngineOpenAI from './models/local-engine-openai'

export const laminaProvider = defineProvider({
  id: ModelProviderEnum.Lamina,
  name: 'Lamina',
  type: ModelProviderType.OpenAI,
  description: 'Local Lamina engine (OpenAI-compatible, no API key)',
  defaultSettings: {
    apiHost: LOCAL_ENGINE_API_HOSTS[ModelProviderEnum.Lamina],
  },
  createModel: (config) => {
    return new LocalEngineOpenAI(
      'Lamina',
      {
        apiKey: config.effectiveApiKey || '',
        apiHost: config.formattedApiHost,
        apiPath: config.formattedApiPath,
        model: config.model,
        temperature: config.settings.temperature,
        topP: config.settings.topP,
        maxOutputTokens: config.settings.maxTokens,
        stream: config.settings.stream,
        useProxy: config.providerSetting.useProxy,
      },
      config.dependencies
    )
  },
  getDisplayName: (modelId, providerSettings) => {
    return `Lamina (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
