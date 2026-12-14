import { getProviderDefinition } from '@shared/providers'
import { listBuiltinProviderModels } from '@shared/providers/list-models'
import type { ModelProvider, ProviderBaseInfo, ProviderModelInfo, ProviderSettings, SessionType } from '@shared/types'
import { createModelDependencies } from '@/adapters'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'
import BaseConfig from './base-config'
import type { ModelSettingUtil } from './interface'

export default class RegistrySettingUtil extends BaseConfig implements ModelSettingUtil {
  public provider: ModelProvider

  constructor(provider: ModelProvider) {
    super()
    this.provider = provider
  }

  async getCurrentModelDisplayName(
    model: string,
    sessionType: SessionType,
    providerSettings?: ProviderSettings,
    _providerBaseInfo?: ProviderBaseInfo
  ): Promise<string> {
    const definition = getProviderDefinition(this.provider)
    if (definition?.getDisplayName) {
      const displayName = definition.getDisplayName(model, providerSettings, sessionType)
      if (displayName instanceof Promise) {
        return displayName
      }
      return displayName
    }
    return `${definition?.name || this.provider} (${providerSettings?.models?.find((m) => m.modelId === model)?.nickname || model})`
  }

  protected async listProviderModels(settings: ProviderSettings): Promise<ProviderModelInfo[]> {
    if (platform.listProviderModels) return platform.listProviderModels(this.provider)
    return listBuiltinProviderModels(
      this.provider,
      settings,
      settingsStore.getState().providers || {},
      await createModelDependencies()
    )
  }
}
