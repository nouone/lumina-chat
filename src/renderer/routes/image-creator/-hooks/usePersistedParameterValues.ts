import { imageSettingsKey, type ImageParameterValues } from '@shared/image-parameters'
import { useEffect, useState } from 'react'
import { getModelImageSettings, imageSettingsStore } from '@/stores/imageSettingsStore'

/**
 * Capability-driven image parameter state with per-provider::model persistence.
 *
 * The persisted key travels with the values in one state object. On a model
 * switch the save effect fires in the same commit as the load effect, while
 * the state still holds the PREVIOUS model's values and key; the key check in
 * the save effect skips that stale write instead of clobbering the newly
 * selected model's persisted settings.
 */
export function usePersistedParameterValues(
  provider: string,
  modelId: string,
  defaults: ImageParameterValues | undefined
): {
  paramState: { key: string; values: ImageParameterValues }
  setParamState: React.Dispatch<React.SetStateAction<{ key: string; values: ImageParameterValues }>>
} {
  const [paramState, setParamState] = useState<{ key: string; values: ImageParameterValues }>({
    key: '',
    values: {},
  })

  useEffect(() => {
    const persisted = getModelImageSettings(provider, modelId)
    setParamState({
      key: `${provider}::${modelId}`,
      values: { ...(defaults ?? {}), ...(persisted?.values ?? {}) },
    })
  }, [defaults, provider, modelId])

  useEffect(() => {
    if (!provider || !modelId) return
    if (paramState.key !== imageSettingsKey(provider, modelId)) return
    imageSettingsStore.getState().setModelSettings(provider, modelId, { values: paramState.values })
  }, [provider, modelId, paramState])

  return { paramState, setParamState }
}