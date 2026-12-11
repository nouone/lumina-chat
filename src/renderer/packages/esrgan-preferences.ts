import { ESRGAN_DEFAULT_TEXTURE } from '@shared/esrgan'
import { useSyncExternalStore } from 'react'

/** Per-user choices for the in-app ESRGAN upscaler (model and texture blend). */
export interface EsrganPreferences {
  /** Installed model name; undefined uses the default model. */
  model?: string
  /** 0..1 share of a plain resize blended back in to keep natural texture. */
  texture: number
}

const STORAGE_KEY = 'esrgan-preferences'
const listeners = new Set<() => void>()
let cached: EsrganPreferences | undefined

function read(): EsrganPreferences {
  if (cached) return cached
  let parsed: Partial<EsrganPreferences> = {}
  try {
    parsed = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}') as Partial<EsrganPreferences>
  } catch {
    // Missing or corrupt: defaults.
  }
  cached = {
    model: typeof parsed.model === 'string' && parsed.model ? parsed.model : undefined,
    texture:
      typeof parsed.texture === 'number' && Number.isFinite(parsed.texture)
        ? Math.min(1, Math.max(0, parsed.texture))
        : ESRGAN_DEFAULT_TEXTURE,
  }
  return cached
}

export function getEsrganPreferences(): EsrganPreferences {
  return read()
}

export function setEsrganPreferences(update: Partial<EsrganPreferences>): void {
  cached = { ...read(), ...update }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(cached))
  } catch {
    // Best effort.
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useEsrganPreferences(): EsrganPreferences {
  return useSyncExternalStore(subscribe, read)
}
