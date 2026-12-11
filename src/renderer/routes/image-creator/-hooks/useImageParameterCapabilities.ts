import {
  resolveImageParameterCapabilities,
  type ResolvedImageParameters,
} from '@shared/image-parameters'
import { imageProgressSupport } from '@/packages/image-progress'
import { useEffect, useState } from 'react'

/** Background re-probes for an engine that missed discovery: every 5s for up to 5 minutes. */
const CAPABILITY_RETRY_DELAY_MS = 5_000
const CAPABILITY_RETRY_ATTEMPTS = 60

/**
 * Resolves the adjustable parameter schema for the selected image model.
 *
 * Native capability discovery runs automatically (cached by origin), so
 * switching models or providers re-resolves the panel without any manual
 * configuration. Until discovery settles, the documented profile applies and
 * detection can only refine it, never contradict the profile's floor.
 */
export function useImageParameterCapabilities(
  provider: string,
  modelId: string,
  isCustomProvider: boolean
): ResolvedImageParameters | undefined {
  const [resolved, setResolved] = useState<{ pair: string; params: ResolvedImageParameters } | undefined>(undefined)

  useEffect(() => {
    if (!provider || !modelId) {
      setResolved(undefined)
      return undefined
    }
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    setResolved(undefined)
    const pair = `${provider}::${modelId}`
    const probe = () => {
      attempts += 1
      void imageProgressSupport
        .detect({ provider, modelId })
        .catch(() => undefined)
        .then((detected) => {
          if (cancelled) return
          setResolved({
            pair,
            params: resolveImageParameterCapabilities({ provider, modelId, isCustomProvider, detected }),
          })
          // A custom engine that missed the probe (busy rendering, still loading)
          // gets re-probed in the background; the panel upgrades from the generic
          // profile to the engine's full settings as soon as it answers.
          if (!detected && isCustomProvider && attempts < CAPABILITY_RETRY_ATTEMPTS) {
            retryTimer = setTimeout(probe, CAPABILITY_RETRY_DELAY_MS)
          }
        })
    }
    probe()
    return () => {
      cancelled = true
      clearTimeout(retryTimer)
    }
  }, [provider, modelId, isCustomProvider])

  // Only expose a resolution that belongs to the currently selected pair. On a
  // switch commit the previous pair's resolution is still in hand; treating it
  // as the new pair's would leak the previous model's defaults into the panel.
  return resolved && resolved.pair === `${provider}::${modelId}` ? resolved.params : undefined
}