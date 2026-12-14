import { listCustomProviderModels } from '@shared/providers/list-models'
import {
  type ModelProvider,
  ModelProviderType,
  type ProviderBaseInfo,
  type ProviderModelInfo,
  type ProviderSettings,
  type SessionType,
} from '@shared/types'
import { createModelDependencies } from '@/adapters'
import platform from '@/platform'
import BaseConfig from './base-config'
import type { ModelSettingUtil } from './interface'

/**
 * Unified setting util for all custom providers.
 * Handles OpenAI, Claude, Gemini, and OpenAIResponses custom provider types.
 */
export default class CustomProviderSettingUtil extends BaseConfig implements ModelSettingUtil {
  public provider: ModelProvider
  private customProviderType: ModelProviderType

  constructor(provider: ModelProvider, customProviderType?: ModelProviderType) {
    super()
    this.provider = provider
    this.customProviderType = customProviderType || ModelProviderType.OpenAI
  }

  async getCurrentModelDisplayName(
    model: string,
    sessionType: SessionType,
    providerSettings?: ProviderSettings,
    providerBaseInfo?: ProviderBaseInfo
  ): Promise<string> {
    const providerName = providerBaseInfo?.name ?? this.getDefaultProviderName()
    const nickname = providerSettings?.models?.find((m) => m.modelId === model)?.nickname
    return `${providerName} (${nickname || model})`
  }

  private getDefaultProviderName(): string {
    switch (this.customProviderType) {
      case ModelProviderType.Claude:
        return 'Custom Claude'
      case ModelProviderType.Gemini:
        return 'Custom Gemini'
      case ModelProviderType.OpenAIResponses:
        return 'Custom OpenAI Responses'
      case ModelProviderType.OpenAI:
      default:
        return 'Custom API'
    }
  }

  protected async listProviderModels(settings: ProviderSettings): Promise<ProviderModelInfo[]> {
    if (platform.listProviderModels) return platform.listProviderModels(this.provider)
    return listCustomProviderModels(this.customProviderType, settings, await createModelDependencies())
  }
}
