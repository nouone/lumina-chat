import type { ImageGeneration } from '@shared/types'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getLogger } from '@/lib/utils'
import { canUpscaleProviderImages } from '@/packages/image-progress'
import { localEsrganStatus, upscaleRecordImage } from '@/stores/imageGenerationActions'
import * as toastActions from '@/stores/toastActions'

const log = getLogger('image-upscale')

/**
 * Standalone ESRGAN upscale for a record's finished images, shared by every
 * place that shows a generation (Image Creator, the chat panel's Image tab).
 * `onUpscale` is undefined when the record's image server has no upscale model
 * or the record is still generating, which hides the gallery button.
 */
export function useImageUpscale(record: ImageGeneration | null | undefined) {
  const { t } = useTranslation()
  const provider = record?.model.provider
  const [supported, setSupported] = useState(false)
  const [upscalingKey, setUpscalingKey] = useState<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setSupported(false)
    if (!provider) return undefined
    // The in-app upscaler works for any image; otherwise ask the image server.
    void localEsrganStatus()
      .then((local) => local?.available || canUpscaleProviderImages(provider))
      .catch((error: unknown) => {
        log.error('Upscale capability check failed:', error)
        return false
      })
      .then((result) => {
        if (!cancelled) setSupported(result)
      })
    return () => {
      cancelled = true
    }
  }, [provider])

  const upscale = useCallback(
    async (imageKey: string) => {
      if (!record || upscalingKey) return
      setUpscalingKey(imageKey)
      try {
        const result = await upscaleRecordImage(record, imageKey)
        const size = result.width && result.height ? ` (${result.width} × ${result.height})` : ''
        toastActions.add(`${t('Upscaled image added')}${size}`)
      } catch (error) {
        log.error('Image upscale failed:', error)
        // The engine has no upscale endpoint: stop offering the button.
        if ((error as { code?: string })?.code === 'upscale_endpoint_missing') setSupported(false)
        toastActions.add(`${t('Upscale failed')}: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        setUpscalingKey(undefined)
      }
    },
    [record, upscalingKey, t]
  )

  const available = supported && !!record && record.status !== 'generating'
  return { onUpscale: available ? upscale : undefined, upscalingKey }
}
