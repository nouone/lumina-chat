import {
  type GenerateImageParams,
  type ImageGenerationHandle,
  ImageGenerationService,
  type StartImageGenerationOptions,
} from '@chatbox/core/application/image-generation'
import { getImageGenerationQueryBridge, type ImageGenerationQueryBridge } from '@chatbox/react'
import { ESRGAN_CHANNELS, type EsrganStatus, type EsrganUpscaleRequest, type EsrganUpscaleResult } from '@shared/esrgan'
import { getModel } from '@shared/providers'
import { validateImageGenerationRequest } from '@shared/providers/definitions/image-models'
import type { ImageGeneration } from '@shared/types'
import { createModelDependencies } from '@/adapters'
import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import { normalizePlausibleModel, normalizePlausibleProvider } from '@/analytics/plausible'
import { getLogger } from '@/lib/utils'
import { getEsrganPreferences } from '@/packages/esrgan-preferences'
import { createHostAwareImageModel } from '@/packages/host-image-generation'
import { getImageModelCapabilities } from '@/packages/image-model-catalog'
import { imageProgressSupport, upscaleProviderImage } from '@/packages/image-progress'
import { startInferenceRequest } from '@/packages/inference-scheduling'
import { pollImageTask, submitImageGeneration } from '@/packages/remote'
import platform from '@/platform'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { publishImageGenerationProgress } from '@/stores/imageGenerationProgress'
import { trackEvent } from '@/utils/track'
import { imageGenerationStore } from './imageGenerationStore'
import { queryClient } from './queryClient'
import { settingsStore } from './settingsStore'

export type { GenerateImageParams, ImageGenerationHandle, StartImageGenerationOptions }

const log = getLogger('image-generation-actions')
let service: ImageGenerationService | undefined
let queries: ImageGenerationQueryBridge | undefined

function getLicenseKey(): string {
  const licenseKey = settingsStore.getState().licenseKey
  if (!licenseKey) throw new Error('License key is required for image generation')
  return licenseKey
}

/** The renderer facade and CLI share the same application-owned image jobs. */
export function getImageGenerationService(): ImageGenerationService {
  if (!service) {
    const instance = new ImageGenerationService({
      storage: platform.getImageGenerationStorage(),
      blobStorage: currentBlobStorage,
      asyncClient: {
        submit: (params) => submitImageGeneration(params, getLicenseKey()),
        poll: (taskId, signal) => pollImageTask(taskId, getLicenseKey(), signal),
      },
      createModel: async (model) =>
        // Host-aware construction: the credential-bearing paint runs behind the
        // named main operation when the desktop scheduler is active, otherwise
        // the current renderer path resolves it from global settings.
        createHostAwareImageModel({ provider: model.provider, modelId: model.modelId }, async () =>
          getModel(
            { provider: model.provider, modelId: model.modelId },
            settingsStore.getState().getSettings(),
            await platform.getConfig(),
            await createModelDependencies()
          )
        ),
      resolveReferenceImage: async (key) => (await createModelDependencies()).storage.getImage(key),
      validateRequest: async (params, signal) => {
        if (params.model.provider === 'chatbox-ai') getLicenseKey()
        const capabilities = await getImageModelCapabilities(
          params.model,
          settingsStore.getState().getSettings(),
          signal
        )
        validateImageGenerationRequest({
          modelId: params.model.modelId,
          capabilities,
          aspectRatio: params.aspectRatio,
          referenceCount: params.referenceImages.length,
        })
      },
      createImageKey: (recordId) => StorageKeyGenerator.picture(`image-gen:${recordId}`),
      imageProgress: imageProgressSupport,
      onGenerate: (params, path) =>
        trackEvent('generate_image', {
          provider: normalizePlausibleProvider(params.model.provider),
          model: normalizePlausibleModel(params.model.provider, params.model.modelId),
          num_images: params.imageGenerateNum || 1,
          has_reference: params.referenceImages.length > 0,
          ...(path === 'direct' ? { path } : {}),
        }),
      onError: (error) => log.error('Image generation failed:', error),
    })
    instance.subscribe(() => {
      imageGenerationStore.getState().setCurrentGeneratingId(instance.getSnapshot().currentGeneratingId)
    })
    instance.subscribeRecords((event) => {
      if (event.type === 'deleted') {
        if (imageGenerationStore.getState().currentRecordId === event.id) {
          imageGenerationStore.getState().setCurrentRecordId(null)
        }
      }
    })
    instance.subscribeProgress((event) => publishImageGenerationProgress(event))
    queries = getImageGenerationQueryBridge(instance, queryClient)
    service = instance
  }
  return service
}

export function getImageGenerationQueries(): ImageGenerationQueryBridge {
  getImageGenerationService()
  if (!queries) throw new Error('Image generation queries are unavailable.')
  return queries
}

export function isGenerating(): boolean {
  return getImageGenerationService().getSnapshot().currentGeneratingId !== null
}

export async function startImageGeneration(
  params: GenerateImageParams,
  options: StartImageGenerationOptions = {}
): Promise<ImageGenerationHandle> {
  // Image generation takes a provider slot until the job reaches a terminal
  // state; queued jobs behind the provider's concurrency limit wait in the
  // scheduler rather than holding provider resources.
  const slot = startInferenceRequest(params.model.provider, 'image')
  try {
    // Wait for scheduler admission before dispatching to the image service,
    // so the configured concurrency limit is actually enforced. A
    // cancel-before-admission rejection flows into the existing catch below.
    await slot.whenRunning()
    const handle = await getImageGenerationService().start(params, options)
    void handle.completion.finally(() => slot.markTerminated())
    imageGenerationStore.getState().setCurrentRecordId(handle.recordId)
    return handle
  } catch (error) {
    slot.markTerminated()
    throw error
  }
}

export async function createAndGenerate(
  params: GenerateImageParams,
  options?: StartImageGenerationOptions
): Promise<string> {
  return (await startImageGeneration(params, options)).recordId
}

export function cancelGeneration(): void {
  getImageGenerationService().cancel()
}

export async function loadRecord(recordId: string): Promise<ImageGeneration | null> {
  const record = await getImageGenerationService().getRecord(recordId)
  if (record) imageGenerationStore.getState().setCurrentRecordId(record.id)
  return record
}

export function clearCurrentRecord(): void {
  imageGenerationStore.getState().setCurrentRecordId(null)
}

export function resumeGeneration(recordId: string): Promise<ImageGeneration | null> {
  return getImageGenerationService().resume(recordId)
}

/**
 * Upscales one finished image of a record with the provider's ESRGAN model and
 * attaches the result to the same record, next to the original.
 */
export async function upscaleRecordImage(
  record: ImageGeneration,
  imageKey: string
): Promise<{ width?: number; height?: number; scale?: number }> {
  const source = /^(https?:|data:)/.test(imageKey) ? imageKey : await currentBlobStorage.get(imageKey)
  if (!source) throw new Error('The image could not be read from storage.')
  if (/^https?:/.test(source)) throw new Error('Only locally stored images can be upscaled.')
  // In-app ESRGAN first (pure super-resolution, seconds); the image server only as a fallback.
  const local = await localEsrganStatus()
  const result = local?.available
    ? ((await window.electronAPI.invoke(ESRGAN_CHANNELS.upscale, {
        image: toDataUrl(source),
        ...getEsrganPreferences(),
      } satisfies EsrganUpscaleRequest)) as EsrganUpscaleResult)
    : await upscaleProviderImage(record.model.provider, source)
  await getImageGenerationService().addImage(record.id, result.image)
  return { width: result.width, height: result.height, scale: result.scale }
}

function toDataUrl(image: string): string {
  return image.startsWith('data:') ? image : `data:image/png;base64,${image}`
}

/** Status of the in-app ESRGAN upscaler; undefined outside the desktop app. */
export async function localEsrganStatus(): Promise<EsrganStatus | undefined> {
  if (typeof window === 'undefined' || !window.electronAPI?.invoke) return undefined
  try {
    return (await window.electronAPI.invoke(ESRGAN_CHANNELS.status)) as EsrganStatus
  } catch {
    return undefined
  }
}

export async function retryGeneration(recordId: string): Promise<void> {
  await getImageGenerationService().retry(recordId)
}
