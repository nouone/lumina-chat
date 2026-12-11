import {
  createSdcppImageJobClient,
  createSdapiProgressWatcher,
  getCachedImageProviderCapabilities,
  getLastKnownImageProviderCapabilities,
  seedImageProviderCapabilities,
  upscaleImageWithSdcpp,
  UPSCALE_ENDPOINT_MISSING,
  type ImageUpscaleResult,
  type ImageGenerationJobClient,
  type ImageProviderCapabilities,
  type ImageGenerationModel,
  type ImageProgressSupport,
  type ImageProviderJsonFetch,
} from '@chatbox/core/application/image-generation'
import { IMAGE_PARAMETER } from '@shared/image-parameters'
import { createModelDependencies } from '@/adapters'
import { getLogger } from '@/lib/utils'
import { settingsStore } from '@/stores/settingsStore'

const log = getLogger('image-progress')

/**
 * Renderer implementation of the provider-agnostic progress support.
 *
 * Capabilities are discovered automatically from each custom provider's API
 * host (native /sdcpp/v1 first, /sdapi/v1/progress fallback) and cached, so
 * no manual configuration is needed when an image provider is added or
 * connected. Requests route through the host request adapter with the desktop
 * proxy path, which keeps the same transport behavior as provider chat/image
 * calls and avoids the engine's same-origin restrictions: engines may gate on
 * the browser Origin header (403 "Request origin is not allowed"), which the
 * renderer's plain fetch always sends but the desktop host's fetch does not.
 */

/** Origin of a custom provider's API host, path-insensitive; undefined for built-ins. */
export function providerImageApiOrigin(providerId: string): string | undefined {
  const settings = settingsStore.getState()
  const isCustom = settings.customProviders?.some((provider) => provider.id === providerId)
  if (!isCustom) return undefined
  const apiHost = settings.providers?.[providerId]?.apiHost
  if (!apiHost?.trim()) return undefined
  try {
    const value = apiHost.trim()
    return new URL(value.includes('://') ? value : `http://${value}`).origin
  } catch {
    return undefined
  }
}

let transportPromise: Promise<ImageProviderJsonFetch> | undefined

function getImageProviderTransport(): Promise<ImageProviderJsonFetch> {
  transportPromise ??= (async () => {
    const dependencies = await createModelDependencies()
    return async (url, init) => {
      const response = await dependencies.request.apiRequest({
        url,
        method: init?.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
        body: init?.body,
        signal: init?.signal,
        retry: 0,
        // The desktop host's fetch carries no browser Origin header, so engines
        // that reject cross-origin requests still answer detection and job calls.
        useProxy: true,
      })
      const text = await response.text()
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        body = undefined
      }
      return { status: response.status, body }
    }
  })()
  return transportPromise
}

/** Test seam: replace the transport factory. */
export function setImageProviderTransportFactory(factory: (() => Promise<ImageProviderJsonFetch>) | undefined): void {
  transportPromise = factory?.()
}

/*
 * Last good capabilities are persisted per origin so an app reload while the
 * engine is busy rendering (and too busy to answer the probe) still shows the
 * engine's full settings instead of the generic fallback.
 */
const PERSISTED_CAPABILITIES_KEY = 'image-provider-capabilities:'

function restorePersistedCapabilities(origin: string): void {
  if (getLastKnownImageProviderCapabilities(origin)) return
  try {
    const raw = globalThis.localStorage?.getItem(PERSISTED_CAPABILITIES_KEY + origin)
    if (!raw) return
    const parsed = JSON.parse(raw) as ImageProviderCapabilities
    if (parsed && typeof parsed === 'object' && parsed.nativeJobs) seedImageProviderCapabilities(origin, parsed)
  } catch {
    // Storage unavailable or corrupt: discovery still works, just without the fallback.
  }
}

function persistCapabilities(origin: string, capabilities: ImageProviderCapabilities): void {
  try {
    globalThis.localStorage?.setItem(PERSISTED_CAPABILITIES_KEY + origin, JSON.stringify(capabilities))
  } catch {
    // Best effort.
  }
}

export const imageProgressSupport: ImageProgressSupport = {
  async detect(model, signal) {
    const origin = providerImageApiOrigin(model.provider)
    if (!origin) return undefined
    restorePersistedCapabilities(origin)
    try {
      const capabilities = await getCachedImageProviderCapabilities(origin, getImageProviderTransport, signal)
      if (capabilities) persistCapabilities(origin, capabilities)
      return capabilities
    } catch (error) {
      log.error(`Image capability discovery failed for ${model.provider}:`, error)
      return undefined
    }
  },
  async jobClient(model, signal) {
    const origin = providerImageApiOrigin(model.provider)
    if (!origin) return undefined
    const capabilities = await imageProgressSupport.detect(model, signal)
    if (!capabilities?.nativeJobs) return undefined
    return createSdcppImageJobClient(origin, await getImageProviderTransport(), capabilities)
  },
  startSdapiProgressPolling(model, context) {
    const origin = providerImageApiOrigin(model.provider)
    if (!origin) return undefined
    // Preserve the actual watcher stop handle: detection is async, so the
    // handle may not exist yet when the caller stops. Late creation checks the
    // flag and stops immediately; the returned stop is idempotent.
    let stopped = false
    let stopWatcher: (() => void) | undefined
    void (async () => {
      try {
        const capabilities = await imageProgressSupport.detect(model, context.signal)
        if (stopped || !capabilities?.sdapiProgress) return
        const watcher = createSdapiProgressWatcher(origin, await getImageProviderTransport(), context)
        if (stopped) {
          watcher()
          return
        }
        stopWatcher = watcher
      } catch (error) {
        log.error(`SDAPI progress monitoring failed for ${model.provider}:`, error)
      }
    })()
    return () => {
      stopped = true
      stopWatcher?.()
    }
  },
}

/** Engines that answered 404 to /sdcpp/v1/upscale this session; they go straight to the hires route. */
const originsWithoutUpscale = new Set<string>()

/** True when the provider's engine can upscale finished images with an ESRGAN model. */
export async function canUpscaleProviderImages(providerId: string): Promise<boolean> {
  const capabilities = await imageProgressSupport.detect({ provider: providerId, modelId: '' })
  if (!capabilities) return false
  // Either the standalone endpoint, or the hires route with an ESRGAN model.
  return !!capabilities.imageUpscale || (!!capabilities.hires && !!capabilities.upscalers?.some((entry) => entry.model))
}

/** Runs the engine's standalone ESRGAN upscale on a finished image (data URL or base64). */
export async function upscaleProviderImage(
  providerId: string,
  image: string,
  signal?: AbortSignal
): Promise<ImageUpscaleResult> {
  const origin = providerImageApiOrigin(providerId)
  if (!origin) throw new Error('This provider does not support image upscaling.')
  const capabilities = await imageProgressSupport.detect({ provider: providerId, modelId: '' }, signal)
  if (!capabilities?.imageUpscale) {
    throw new Error('No ESRGAN upscale model is loaded on the image server.')
  }
  // Name the ESRGAN model explicitly; older builds may not pick a default.
  const upscaler = capabilities.upscalers?.find((entry) => entry.imageUpscale)?.name
  const modelUpscaler = capabilities.upscalers?.find((entry) => entry.model)?.name
  const canUseHires = !!capabilities.hires && !!modelUpscaler
  if (!originsWithoutUpscale.has(origin)) {
    try {
      return await upscaleImageWithSdcpp(origin, await getImageProviderTransport(), { image, upscaler }, signal)
    } catch (error) {
      if ((error as { code?: string })?.code !== UPSCALE_ENDPOINT_MISSING || !canUseHires) throw error
      // No standalone endpoint on this build: use the hires route from now on.
      originsWithoutUpscale.add(origin)
    }
  }
  if (!canUseHires || !modelUpscaler) {
    throw new Error('This sd-server build has no upscale endpoint and no ESRGAN model for the hires pass.')
  }
  return upscaleViaHires(origin, capabilities, modelUpscaler, image, signal)
}

/** Natural size of an image given as a data URL (renderer only). */
function imageSize(image: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const element = new Image()
    element.onload = () => resolve({ width: element.naturalWidth, height: element.naturalHeight })
    element.onerror = () => reject(new Error('The image could not be decoded for upscaling.'))
    element.src = image.startsWith('data:') ? image : `data:image/png;base64,${image}`
  })
}

const HIRES_UPSCALE_TIMEOUT_MS = 5 * 60_000

/**
 * ESRGAN upscale for engines without /sdcpp/v1/upscale: an image-to-image job
 * that barely changes the input (strength 0.01) with a hires pass using the
 * ESRGAN model and a single, minimal refine step. The engine requires a
 * non-zero refine, so this is not a pure upscale, but the change is negligible.
 */
async function upscaleViaHires(
  origin: string,
  capabilities: ImageProviderCapabilities,
  upscaler: string,
  image: string,
  signal?: AbortSignal
): Promise<ImageUpscaleResult> {
  const source = await imageSize(image)
  const multiple = capabilities.sizeMultiple && capabilities.sizeMultiple > 0 ? capabilities.sizeMultiple : 8
  const snap = (value: number) => Math.max(multiple, Math.round(value / multiple) * multiple)
  const width = snap(source.width)
  const height = snap(source.height)
  const maxEdge = Math.min(capabilities.limits?.maxWidth ?? 4096, capabilities.limits?.maxHeight ?? 4096)
  // ESRGAN x4 models scale by 4; stay inside the engine's output limit.
  const scale = Math.floor(Math.min(4, maxEdge / Math.max(width, height)) * 4) / 4
  if (scale <= 1) throw new Error(`The image is already at the server's ${maxEdge}px size limit.`)

  const client = createSdcppImageJobClient(origin, await getImageProviderTransport(), capabilities)
  const jobId = await client.submit(
    {
      prompt: 'high quality photo',
      width,
      height,
      initImage: image.startsWith('data:') ? image : `data:image/png;base64,${image}`,
      parameters: {
        [IMAGE_PARAMETER.denoiseStrength]: 0.01,
        [IMAGE_PARAMETER.hiresUpscaler]: upscaler,
        [IMAGE_PARAMETER.hiresScale]: scale,
        [IMAGE_PARAMETER.hiresDenoise]: 0.01,
        [IMAGE_PARAMETER.hiresSteps]: 1,
      },
    },
    signal
  )
  const deadline = Date.now() + HIRES_UPSCALE_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await client.cancel(jobId).catch(() => undefined)
      throw new Error('Upscale cancelled.')
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    const snapshot = await client.poll(jobId, signal)
    if (snapshot.status === 'completed') {
      const result = snapshot.images?.[0]
      if (!result) throw new Error('Upscale finished without an image.')
      return { image: result, upscaler, scale, width: Math.round(width * scale), height: Math.round(height * scale) }
    }
    if (snapshot.status === 'failed') throw new Error(snapshot.error?.message || 'Upscale failed on the image server.')
    if (snapshot.status === 'cancelled') throw new Error('Upscale was cancelled on the image server.')
  }
  await client.cancel(jobId).catch(() => undefined)
  throw new Error('Upscale timed out.')
}

/** Fire-and-forget discovery when a provider is detected, added, or connected. */
export function warmProviderImageCapabilities(providerId: string): void {
  const origin = providerImageApiOrigin(providerId)
  if (!origin) return
  void getCachedImageProviderCapabilities(origin, getImageProviderTransport).catch(() => undefined)
}

export type { ImageGenerationJobClient }