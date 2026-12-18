import { ModelProviderEnum, ModelProviderType } from '../../types'
import { defineProvider } from '../registry'
import { LOCAL_ENGINE_API_HOSTS } from '../local-engine-defaults'
import LocalEngineOpenAI from './models/local-engine-openai'

export const basaltProvider = defineProvider({
  id: ModelProviderEnum.Basalt,
  name: 'Basalt',
  type: ModelProviderType.OpenAI,
  description: 'Local Basalt engine (OpenAI-compatible, no API key)',
  defaultSettings: {
    apiHost: LOCAL_ENGINE_API_HOSTS[ModelProviderEnum.Basalt],
  },
  createModel: (config) => {
    return new LocalEngineOpenAI(
      'Basalt',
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
    return `Basalt (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
