import type { ImageParameterValues } from '@shared/image-parameters'

/**
 * User-saved generation presets, stored in localStorage under one key.
 * Best-effort everywhere: a storage failure never breaks the panel.
 */

const STORAGE_KEY = 'wao.image-presets'

export interface UserPreset {
  name: string
  values: ImageParameterValues
}

export function loadUserPresets(): UserPreset[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is UserPreset =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as UserPreset).name === 'string' &&
        Boolean((entry as UserPreset).values) &&
        typeof (entry as UserPreset).values === 'object'
    )
  } catch {
    return []
  }
}

export function saveUserPreset(name: string, values: ImageParameterValues): UserPreset[] {
  const trimmed = name.trim()
  const presets = loadUserPresets().filter((preset) => preset.name !== trimmed)
  presets.push({ name: trimmed, values: { ...values } })
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(presets))
  } catch {
    // Persistence is best-effort; the session keeps working without it.
  }
  return presets
}