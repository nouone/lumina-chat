import { createStore } from 'zustand'
import { imageSettingsKey, type ImageParameterValues } from '@shared/image-parameters'

/** Per-provider, per-model image generation settings, persisted locally. */
export interface ImageModelSettings {
  /** Last selected aspect ratio for this provider/model pair. */
  aspectRatio?: string
  /** Unified generation parameter values (see @shared/image-parameters). */
  values: ImageParameterValues
}

type PersistedSettings = Record<string, ImageModelSettings>

const STORAGE_KEY = 'wao.image-settings'

function readStorage(): PersistedSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as PersistedSettings
  } catch {
    return {}
  }
}

function writeStorage(settings: PersistedSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Persistence is best-effort; the session keeps working without it.
  }
}

interface ImageSettingsState {
  settings: PersistedSettings
  setModelSettings: (provider: string, modelId: string, patch: Partial<ImageModelSettings>) => void
  resetModelSettings: (provider: string, modelId: string) => void
}

export const imageSettingsStore = createStore<ImageSettingsState>((set) => ({
  settings: readStorage(),
  setModelSettings: (provider, modelId, patch) =>
    set((state) => {
      const key = imageSettingsKey(provider, modelId)
      const current = state.settings[key] ?? { values: {} }
      const settings = { ...state.settings, [key]: { ...current, ...patch } }
      writeStorage(settings)
      return { settings }
    }),
  resetModelSettings: (provider, modelId) =>
    set((state) => {
      const key = imageSettingsKey(provider, modelId)
      if (!(key in state.settings)) return {}
      const settings = { ...state.settings }
      delete settings[key]
      writeStorage(settings)
      return { settings }
    }),
}))

export function getModelImageSettings(provider: string, modelId: string): ImageModelSettings | undefined {
  return imageSettingsStore.getState().settings[imageSettingsKey(provider, modelId)]
}