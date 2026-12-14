import { getSystemProviders } from '@shared/providers'
import type { ProviderModelInfo } from '@shared/types'
import { identity, isUndefined, omitBy } from 'lodash'
import platform from '@/platform'
import { settingsService, settingsStore } from '@/stores/settingsStore'
import { getModelSettingUtil } from './index'

function updateModelInfo(localModel: ProviderModelInfo, newModelInfo: ProviderModelInfo) {
  return {
    ...newModelInfo,
    ...omitBy(localModel, identity),
  }
}

function updateLocalModels(providerId: string, latestModels: ProviderModelInfo[], mergeModelInfo = updateModelInfo) {
  const settings = settingsStore.getState().getSettings()

  if (!settings) return

  const localModels = settings.providers?.[providerId]?.models
  if (!localModels) return
  const updatedModels = localModels.map((model) => {
    const latestModel = latestModels.find((m) => m.modelId === model.modelId)
    if (!latestModel) return model
    return mergeModelInfo(model, latestModel)
  })

  settingsStore.setState((state) => ({
    ...state,
    providers: {
      ...settings.providers,
      [providerId]: {
        ...settings.providers?.[providerId],
        models: updatedModels,
      },
    },
  }))
}

export async function updateAllLocalModels() {
  const builtinProviders = getSystemProviders()
  for (const provider of builtinProviders) {
    updateLocalModels(provider.id, provider.defaultSettings?.models ?? [])
  }
  if (!platform.listProviderModels) return

  await settingsService.flushPersistence()
  const { providers, customProviders } = settingsStore.getState()
  await Promise.all(
    [...builtinProviders, ...(customProviders ?? [])].map(async (provider) => {
      const settings = providers?.[provider.id]
      if (!settings?.models?.length) return
      const util = getModelSettingUtil(provider.id, provider.isCustom ? provider.type : undefined)
      const models = await util.getMergeOptionGroups({ ...settings, models: [] })
      updateLocalModels(provider.id, models, (local, latest) => ({
        ...latest,
        ...omitBy(local, isUndefined),
      }))
    })
  )
}
