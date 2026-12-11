import type { ModelProvider, ProviderBaseInfo, ProviderModelInfo, ProviderSettings, SessionType } from '@shared/types'

export interface ModelSettingUtil {
  provider: ModelProvider
  // Model name shown below the message
  getCurrentModelDisplayName(
    model: string,
    sessionType: SessionType,
    providerSettings?: ProviderSettings,
    providerBaseInfo?: ProviderBaseInfo
  ): Promise<string>
  // Get this provider's remote model groups
  getMergeOptionGroups(providerSettings: ProviderSettings): Promise<ProviderModelInfo[]>
}
