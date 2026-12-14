import { mergeSharedOAuthProviderSettings, resolveEffectiveApiKey } from '../oauth'
import {
  type ModelProvider,
  ModelProviderType,
  type ProviderModelInfo,
  type ProviderSettings,
  type Settings,
} from '../types'
import type { ModelDependencies } from '../types/adapters'
import CustomClaude from './definitions/models/custom-claude'
import CustomGemini from './definitions/models/custom-gemini'
import CustomOpenAI from './definitions/models/custom-openai'
import CustomOpenAIResponses from './definitions/models/custom-openai-responses'
import { getProviderDefinition } from './index'

export async function listBuiltinProviderModels(
  provider: ModelProvider,
  settings: ProviderSettings,
  storedProviders: NonNullable<Settings['providers']>,
  dependencies: ModelDependencies
): Promise<ProviderModelInfo[]> {
  const definition = getProviderDefinition(provider)
  if (!definition) {
    return []
  }

  const mergedSettings = mergeSharedOAuthProviderSettings(provider, {
    ...storedProviders,
    [provider]: {
      ...(storedProviders[provider] || {}),
      ...settings,
    },
  })
  const model: ProviderModelInfo = mergedSettings.models?.[0] ||
    settings.models?.[0] ||
    definition.defaultSettings?.models?.[0] || { modelId: '' }

  // When OAuth is active, use the provider's default API host (OAuth tokens are issued for specific endpoints)
  const isOAuthActive = mergedSettings.activeAuthMode === 'oauth' && !!mergedSettings.oauth?.accessToken
  const formattedApiHost = (
    (isOAuthActive ? '' : mergedSettings.apiHost) ||
    definition.defaultSettings?.apiHost ||
    ''
  ).trim()

  const modelInstance = definition.createModel({
    settings: { provider, modelId: model.modelId },
    globalSettings: { providers: { [provider]: mergedSettings } } as Parameters<
      typeof definition.createModel
    >[0]['globalSettings'],
    config: { uuid: '' },
    dependencies,
    providerSetting: mergedSettings,
    formattedApiHost,
    formattedApiPath: mergedSettings.apiPath || definition.defaultSettings?.apiPath || '',
    model,
    effectiveApiKey: resolveEffectiveApiKey(mergedSettings, dependencies.platformType || 'desktop'),
  })

  if ('listModels' in modelInstance && typeof modelInstance.listModels === 'function') {
    return modelInstance.listModels()
  }

  return []
}

function getDefaultCustomModelId(type: ModelProviderType | undefined): string {
  switch (type) {
    case ModelProviderType.Claude:
      return 'claude-3-5-sonnet-20241022'
    case ModelProviderType.Gemini:
      return 'gemini-2.0-flash-exp'
    case ModelProviderType.OpenAIResponses:
    case ModelProviderType.OpenAI:
    default:
      return 'gpt-4o-mini'
  }
}

export async function listCustomProviderModels(
  type: ModelProviderType | undefined,
  settings: ProviderSettings,
  dependencies: ModelDependencies
): Promise<ProviderModelInfo[]> {
  const model = settings.models?.[0] || { modelId: getDefaultCustomModelId(type) }

  switch (type) {
    case ModelProviderType.Claude: {
      const customClaude = new CustomClaude(
        {
          apiHost: settings.apiHost!,
          apiKey: settings.apiKey!,
          model,
          temperature: 0,
          useProxy: settings.useProxy,
        },
        dependencies
      )
      return customClaude.listModels()
    }
    case ModelProviderType.Gemini: {
      const customGemini = new CustomGemini(
        {
          apiHost: settings.apiHost!,
          apiKey: settings.apiKey!,
          model,
          temperature: 0,
          useProxy: settings.useProxy,
        },
        dependencies
      )
      return customGemini.listModels()
    }
    case ModelProviderType.OpenAIResponses: {
      const customOpenAIResponses = new CustomOpenAIResponses(
        {
          apiHost: settings.apiHost || '',
          apiKey: settings.apiKey || '',
          apiPath: settings.apiPath || '',
          model,
          temperature: 0,
          useProxy: settings.useProxy,
        },
        dependencies
      )
      return customOpenAIResponses.listModels()
    }
    case ModelProviderType.OpenAI:
    default: {
      const customOpenAI = new CustomOpenAI(
        {
          apiHost: settings.apiHost!,
          apiKey: settings.apiKey!,
          apiPath: settings.apiPath!,
          model,
          temperature: 0,
          useProxy: settings.useProxy,
        },
        dependencies
      )
      return customOpenAI.listModels()
    }
  }
}
