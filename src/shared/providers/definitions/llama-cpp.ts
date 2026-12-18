import { ModelProviderEnum, ModelProviderType } from '../../types'
import { defineProvider } from '../registry'
import { LOCAL_ENGINE_API_HOSTS } from '../local-engine-defaults'
import LocalEngineOpenAI from './models/local-engine-openai'

export const llamaCppProvider = defineProvider({
  id: ModelProviderEnum.LlamaCpp,
  name: 'llama.cpp Server',
  type: ModelProviderType.OpenAI,
  description: 'Local llama.cpp server (OpenAI-compatible, no API key)',
  defaultSettings: {
    apiHost: LOCAL_ENGINE_API_HOSTS[ModelProviderEnum.LlamaCpp],
  },
  createModel: (config) => {
    return new LocalEngineOpenAI(
      'llama.cpp',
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
    return `llama.cpp (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
