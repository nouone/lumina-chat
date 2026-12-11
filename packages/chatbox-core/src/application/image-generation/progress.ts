import type { ImageGenerationModel } from '../../types'
import {
  hiresUpscalerNames,
  IMAGE_PARAMETER,
  isHiresEnabled,
  type DetectedImageCapabilities,
  type ImageParameterValues,
} from '@shared/image-parameters'
import { getOpenAIImageSizeForRatio } from '@shared/providers/definitions/image-models'

/**
 * Provider-agnostic image generation progress monitoring.
 *
 * The UI and ImageGenerationService only see the interfaces below; protocol
 * knowledge of a specific engine (stable-diffusion.cpp's /sdcpp/v1 job API,
 * AUTOMATIC1111-style /sdapi/v1/progress) stays inside this module's client
 * factories. Nothing here couples consumers to stable-diffusion.cpp.
 */

/** Poll cadence for generation telemetry, per the monitoring contract. */
export const IMAGE_PROGRESS_POLL_INTERVAL_MS = 500

/** Re-probe cadence for provider capabilities; discovery is automatic, never manual. */
export const IMAGE_CAPABILITIES_CACHE_TTL_MS = 60_000

export interface ImageProviderCapabilities extends DetectedImageCapabilities {
  /** The provider exposes a native async job API with per-job progress. */
  nativeJobs: boolean
  /** The provider exposes an AUTOMATIC1111-style /sdapi/v1/progress endpoint. */
  sdapiProgress: boolean
  /** The provider advertises intermediate preview frames. */
  preview: boolean
  /** The provider advertises cancellation of queued or running jobs. */
  cancel: boolean
  /** Native generation modes, e.g. ['img_gen', 'vid_gen']. Empty when unknown. */
  supportedModes: string[]
  /** Preview modes a native provider can produce, e.g. ['none', 'proj', 'tae', 'vae']. */
  previewModes: string[]
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string')
  return items.length ? items : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Reads the advertised server defaults for the active generation mode. */
function parseSdcppDefaults(source: Record<string, unknown> | undefined) {
  if (!source) return undefined
  const sampleParams = isRecord(source.sample_params) ? source.sample_params : undefined
  const guidance = sampleParams && isRecord(sampleParams.guidance) ? sampleParams.guidance : undefined
  const defaults: DetectedImageCapabilities['defaults'] = {}
  const width = numberOrUndefined(source.width)
  const height = numberOrUndefined(source.height)
  const sampleMethod = typeof sampleParams?.sample_method === 'string' ? sampleParams.sample_method : undefined
  const sampleSteps = numberOrUndefined(sampleParams?.sample_steps)
  const scheduler = typeof sampleParams?.scheduler === 'string' ? sampleParams.scheduler : undefined
  const txtCfg = numberOrUndefined(guidance?.txt_cfg)
  const distilledGuidance = numberOrUndefined(guidance?.distilled_guidance)
  const clipSkip = numberOrUndefined(source.clip_skip)
  const strength = numberOrUndefined(source.strength)
  const seed = numberOrUndefined(source.seed)
  const batchCount = numberOrUndefined(source.batch_count)
  const outputFormat = typeof source.output_format === 'string' ? source.output_format : undefined
  const outputCompression = numberOrUndefined(source.output_compression)
  if (width !== undefined) defaults.width = width
  if (height !== undefined) defaults.height = height
  if (sampleMethod !== undefined) defaults.sampleMethod = sampleMethod
  if (sampleSteps !== undefined) defaults.sampleSteps = sampleSteps
  if (scheduler !== undefined) defaults.scheduler = scheduler
  if (txtCfg !== undefined) defaults.txtCfg = txtCfg
  if (distilledGuidance !== undefined) defaults.distilledGuidance = distilledGuidance
  if (clipSkip !== undefined) defaults.clipSkip = clipSkip
  if (strength !== undefined) defaults.strength = strength
  if (seed !== undefined) defaults.seed = seed
  if (batchCount !== undefined) defaults.batchCount = batchCount
  if (outputFormat !== undefined) defaults.outputFormat = outputFormat
  if (outputCompression !== undefined) defaults.outputCompression = outputCompression
  if (isRecord(source.hires)) {
    const hires = source.hires
    const parsedHires: NonNullable<NonNullable<DetectedImageCapabilities['defaults']>['hires']> = {}
    if (typeof hires.enabled === 'boolean') parsedHires.enabled = hires.enabled
    if (typeof hires.upscaler === 'string') parsedHires.upscaler = hires.upscaler
    const scale = numberOrUndefined(hires.scale)
    const steps = numberOrUndefined(hires.steps)
    const denoisingStrength = numberOrUndefined(hires.denoising_strength)
    if (scale !== undefined) parsedHires.scale = scale
    if (steps !== undefined) parsedHires.steps = steps
    if (denoisingStrength !== undefined) parsedHires.denoisingStrength = denoisingStrength
    if (Object.keys(parsedHires).length) defaults.hires = parsedHires
  }
  return Object.keys(defaults).length ? defaults : undefined
}

export interface ImageGenerationProgressUpdate {
  /** Execution stage, e.g. 'conditioning', 'sampling', 'vae_decode', 'encoding'. */
  stage?: string
  /** Stage detail, e.g. 'positive_prompt' or 'high_noise'. */
  detail?: string
  /** Completed units in the current stage/pass (sampling steps for sampling). */
  step?: number
  /** Actual total units for the current stage/pass. */
  totalSteps?: number
  /** Percent (0-100) of the current sampling pass. */
  percent?: number
  /** Job execution time so far, excluding queue time. */
  elapsedMs?: number
  /** Sampling iterations per second, derived from stage timing. */
  iterationsPerSecond?: number
  /** Estimated remaining time for the current pass. */
  remainingMs?: number
  /** Zero-based queue position while the job waits for the execution lock. */
  queuePosition?: number
  /** Intermediate preview frame as a data URL, when advertised. */
  previewImage?: string
}

/** Normalized job snapshot; the sdcpp client maps the server's snake_case fields onto it. */
export interface ImageGenerationJobSnapshot {
  status: string
  queuePosition?: number
  progress?: {
    stage?: string
    detail?: string
    pass?: number
    completed?: number | null
    total?: number | null
    unit?: string | null
    stageElapsedMs?: number
    elapsedMs?: number
  }
  preview?: {
    pass?: number
    step?: number
    totalSteps?: number
    b64Json?: string
  }
  /** Completed images as data URLs. */
  images?: string[]
  error?: {
    code?: string
    message?: string
  }
}

export interface NativeImageJobRequest {
  prompt: string
  promptImages?: Record<string, string>
  negativePrompt?: string
  width?: number
  height?: number
  count?: number
  /** Image-to-image source (data URL or base64); its strength comes from parameters.denoiseStrength. */
  initImage?: string
  /** Unified parameter values (see @shared/image-parameters); the client maps
   * the keys it understands onto native request fields and drops the rest. */
  parameters?: ImageParameterValues
}

export interface ImageGenerationJobClient {
  readonly capabilities: ImageProviderCapabilities
  /** Submits a generation job and returns its id. */
  submit(request: NativeImageJobRequest, signal?: AbortSignal): Promise<string>
  /** Fetches the current job state; call until a terminal status. */
  poll(jobId: string, signal?: AbortSignal): Promise<ImageGenerationJobSnapshot>
  /** Requests cancellation; safe to repeat per the provider contract. */
  cancel(jobId: string): Promise<void>
}

export interface ImageProgressPollContext {
  onProgress: (update: ImageGenerationProgressUpdate) => void
  signal: AbortSignal
}

/**
 * Provider-agnostic progress support injected into ImageGenerationService.
 * Implementations resolve a provider's capabilities and build engine clients;
 * the service never inspects engine-specific payloads itself.
 */
export interface ImageProgressSupport {
  /** Detected capabilities for the record's model provider; undefined when undiscoverable. */
  detect(model: ImageGenerationModel, signal?: AbortSignal): Promise<ImageProviderCapabilities | undefined>
  /** A native job client when capabilities advertise async jobs; undefined otherwise. */
  jobClient?(model: ImageGenerationModel, signal?: AbortSignal): Promise<ImageGenerationJobClient | undefined>
  /**
   * Starts polling a compatibility progress endpoint while a synchronous
   * generation runs. Returns a stop function, or undefined when unsupported.
   */
  startSdapiProgressPolling?(
    model: ImageGenerationModel,
    context: ImageProgressPollContext
  ): (() => void) | undefined
}

/** Minimal JSON HTTP transport injected by the host; keeps this module transport-free. */
export interface ImageProviderJsonFetch {
  (
    url: string,
    init?: {
      method?: string
      headers?: Record<string, string>
      body?: string
      signal?: AbortSignal
    }
  ): Promise<{ status: number; body?: unknown }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses a /sdcpp/v1/capabilities payload. Mode-aware fields are primary;
 * the deprecated top-level mirrors are the fallback. Preview and cancellation
 * come from the feature declarations the server advertises for the mode.
 */
export function parseSdcppCapabilities(payload: unknown): ImageProviderCapabilities | undefined {
  if (!isRecord(payload)) return undefined
  const currentMode = typeof payload.current_mode === 'string' ? payload.current_mode : undefined
  const supportedModes = Array.isArray(payload.supported_modes)
    ? payload.supported_modes.filter((mode): mode is string => typeof mode === 'string')
    : currentMode
      ? [currentMode]
      : []
  const byMode = isRecord(payload.features_by_mode) ? payload.features_by_mode : undefined
  const modeFeatures = currentMode && isRecord(byMode?.[currentMode]) ? byMode[currentMode] : undefined
  const features = modeFeatures ?? (isRecord(payload.features) ? payload.features : undefined)
  const feature = (name: string) => features?.[name] === true
  const capabilities: ImageProviderCapabilities = {
    nativeJobs: true,
    sdapiProgress: false,
    preview: feature('preview'),
    cancel: feature('cancel_generating') || feature('cancel_queued'),
    supportedModes,
    previewModes: Array.isArray(payload.preview_modes)
      ? payload.preview_modes.filter((mode): mode is string => typeof mode === 'string')
      : [],
  }

  // The loaded model file (model.name/stem/path, or the runtime's diffusion
  // model slot) identifies the real checkpoint for flavor detection.
  const model = isRecord(payload.model) ? payload.model : undefined
  const runtimeModels = isRecord(payload.runtime) && isRecord(payload.runtime.models) ? payload.runtime.models : undefined
  const modelParts = [model?.name, model?.stem, model?.path, runtimeModels?.diffusion_model, runtimeModels?.model].filter(
    (part): part is string => typeof part === 'string' && part.trim() !== ''
  )
  if (modelParts.length) capabilities.loadedModel = [...new Set(modelParts)].join(' ')

  // Hires fix is advertised per mode (features_by_mode.img_gen.hires); the flag's
  // value type is not pinned by the API doc, so anything but false/absent counts.
  const hiresFlag = features?.hires
  if (hiresFlag !== undefined && hiresFlag !== false && hiresFlag !== null) capabilities.hires = true
  if (Array.isArray(payload.upscalers)) {
    const upscalers = payload.upscalers
      .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.name === 'string')
      .map((entry) => ({
        name: entry.name as string,
        model: entry.model === true,
        // Builds that predate the image_upscale flag omit it; a model-backed
        // (ESRGAN) entry is then assumed usable, and a missing endpoint is
        // reported clearly when the upscale is attempted.
        imageUpscale: entry.image_upscale === true || (entry.image_upscale === undefined && entry.model === true),
      }))
    if (upscalers.length) capabilities.upscalers = upscalers
  }
  // Standalone ESRGAN upscale of finished images (/sdcpp/v1/upscale).
  if (
    payload.upscale !== false &&
    (payload.upscale === true || capabilities.upscalers?.some((entry) => entry.imageUpscale))
  ) {
    capabilities.imageUpscale = true
  }

  const samplers = stringList(payload.samplers)
  if (samplers) capabilities.samplers = samplers
  const schedulers = stringList(payload.schedulers)
  if (schedulers) capabilities.schedulers = schedulers
  if (Array.isArray(payload.loras)) {
    const loras = payload.loras
      .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.name === 'string' && typeof entry.path === 'string')
      .map((entry) => ({ name: entry.name as string, path: entry.path as string }))
    if (loras.length) capabilities.loras = loras
  }
  if (isRecord(payload.limits)) {
    const limits = payload.limits
    const parsed: DetectedImageCapabilities['limits'] = {}
    const minWidth = numberOrUndefined(limits.min_width)
    const maxWidth = numberOrUndefined(limits.max_width)
    const minHeight = numberOrUndefined(limits.min_height)
    const maxHeight = numberOrUndefined(limits.max_height)
    const maxBatchCount = numberOrUndefined(limits.max_batch_count)
    const maxUpscaleWidth = numberOrUndefined(limits.max_upscale_width)
    const maxUpscaleHeight = numberOrUndefined(limits.max_upscale_height)
    if (maxUpscaleWidth !== undefined) parsed.maxUpscaleWidth = maxUpscaleWidth
    if (maxUpscaleHeight !== undefined) parsed.maxUpscaleHeight = maxUpscaleHeight
    if (minWidth !== undefined) parsed.minWidth = minWidth
    if (maxWidth !== undefined) parsed.maxWidth = maxWidth
    if (minHeight !== undefined) parsed.minHeight = minHeight
    if (maxHeight !== undefined) parsed.maxHeight = maxHeight
    if (maxBatchCount !== undefined) parsed.maxBatchCount = maxBatchCount
    if (Object.keys(parsed).length) capabilities.limits = parsed
  }
  const runtimeRecipe = isRecord(payload.runtime) && isRecord(payload.runtime.runtime_recipe) ? payload.runtime.runtime_recipe : undefined
  const sizeMultiple = numberOrUndefined(runtimeRecipe?.size_multiple)
  if (sizeMultiple !== undefined && sizeMultiple > 0) capabilities.sizeMultiple = sizeMultiple
  const outputFormatsByMode = isRecord(payload.output_formats_by_mode) && currentMode ? payload.output_formats_by_mode[currentMode] : undefined
  const outputFormats = stringList(outputFormatsByMode) ?? stringList(payload.output_formats)
  if (outputFormats) capabilities.outputFormats = outputFormats
  if (isRecord(payload.generation_features)) {
    const generationFeatures: Record<string, boolean> = {}
    for (const [name, value] of Object.entries(payload.generation_features)) {
      if (typeof value === 'boolean') generationFeatures[name] = value
    }
    if (Object.keys(generationFeatures).length) capabilities.generationFeatures = generationFeatures
  }
  const defaultsByMode =
    isRecord(payload.defaults_by_mode) && currentMode && isRecord(payload.defaults_by_mode[currentMode])
      ? (payload.defaults_by_mode[currentMode] as Record<string, unknown>)
      : undefined
  const defaults = parseSdcppDefaults(defaultsByMode ?? (isRecord(payload.defaults) ? payload.defaults : undefined))
  if (defaults) capabilities.defaults = defaults

  return capabilities
}

/**
 * Chooses the preview mode to request when a native provider advertises one.
 * Latent projection is cheapest; any advertised mode is acceptable otherwise.
 */
export function selectPreviewMode(capabilities: ImageProviderCapabilities): string | undefined {
  if (!capabilities.preview || !capabilities.previewModes.length) return undefined
  const modes = capabilities.previewModes.filter((mode) => mode !== 'none')
  if (!modes.length) return undefined
  return modes.includes('proj') ? 'proj' : modes[0]
}

/** True when an /sdapi/v1/progress payload has the documented shape. */
export function isSdapiProgressPayload(payload: unknown): payload is Record<string, unknown> {
  return isRecord(payload) && typeof payload.progress === 'number' && isRecord(payload.state)
}

/** Projects an /sdapi/v1/progress payload; undefined when no task is active. */
export function parseSdapiProgressPayload(payload: unknown): ImageGenerationProgressUpdate | undefined {
  if (!isSdapiProgressPayload(payload)) return undefined
  const state = payload.state as Record<string, unknown>
  const active = typeof state.job === 'string' && state.job !== ''
  const step = typeof state.sampling_step === 'number' && state.sampling_step > 0 ? state.sampling_step : undefined
  const totalSteps =
    typeof state.sampling_steps === 'number' && state.sampling_steps > 0 ? state.sampling_steps : undefined
  const update: ImageGenerationProgressUpdate = {}
  if (step !== undefined && totalSteps !== undefined) {
    update.step = step
    update.totalSteps = totalSteps
    update.percent = Math.min(100, Math.round((step / totalSteps) * 100))
  } else if (typeof payload.progress === 'number' && payload.progress > 0) {
    update.percent = Math.min(100, Math.round(payload.progress * 100))
  }
  if (typeof payload.eta_relative === 'number' && payload.eta_relative > 0) {
    update.remainingMs = payload.eta_relative * 1000
  }
  if (typeof payload.current_image === 'string' && payload.current_image) {
    update.previewImage = `data:image/jpeg;base64,${payload.current_image}`
  }
  // An idle endpoint answers with progress=0 and an empty job; treat that as
  // "no telemetry" so the UI keeps its indeterminate indicator.
  if (!active && Object.keys(update).length === 0) return undefined
  return Object.keys(update).length ? update : undefined
}

/**
 * Projects a normalized job snapshot into a progress update. Sampling telemetry
 * reflects the current pass (the server publishes per-pass ratios); rate and
 * ETA derive from the stage's own elapsed time. Unknown totals stay absent.
 */
export function projectJobSnapshot(
  snapshot: ImageGenerationJobSnapshot,
  options: { previewEnabled?: boolean } = {}
): ImageGenerationProgressUpdate {
  const update: ImageGenerationProgressUpdate = {}
  const progress = snapshot.progress
  if (progress) {
    if (typeof progress.stage === 'string') update.stage = progress.stage
    if (typeof progress.detail === 'string' && progress.detail) update.detail = progress.detail
    if (typeof progress.elapsedMs === 'number') update.elapsedMs = progress.elapsedMs
    if (
      progress.unit === 'steps' &&
      typeof progress.completed === 'number' &&
      typeof progress.total === 'number' &&
      progress.total > 0
    ) {
      update.step = progress.completed
      update.totalSteps = progress.total
      update.percent = Math.min(100, Math.round((progress.completed / progress.total) * 100))
      const stageElapsedMs = progress.stageElapsedMs
      if (progress.completed > 0 && typeof stageElapsedMs === 'number' && stageElapsedMs > 0) {
        const iterationsPerSecond = progress.completed / (stageElapsedMs / 1000)
        update.iterationsPerSecond = iterationsPerSecond
        const remaining = Math.max(0, progress.total - progress.completed)
        update.remainingMs = (remaining / iterationsPerSecond) * 1000
      }
    }
  }
  const waiting =
    snapshot.status === 'queued' || progress?.stage === 'queued' || progress?.stage === 'waiting'
  if (waiting && typeof snapshot.queuePosition === 'number') {
    update.queuePosition = snapshot.queuePosition
    update.stage = update.stage ?? (progress?.stage ?? 'queued')
  }
  if (options.previewEnabled && typeof snapshot.preview?.b64Json === 'string' && snapshot.preview.b64Json) {
    update.previewImage = `data:image/png;base64,${snapshot.preview.b64Json}`
  }
  return update
}

/** Maps an aspect ratio onto native width/height using the OpenAI-style size table. */
export function resolveNativeJobDimensions(
  modelId: string,
  aspectRatio?: string
): { width?: number; height?: number } {
  if (!aspectRatio || aspectRatio === 'auto') return {}
  const size = getOpenAIImageSizeForRatio(modelId, aspectRatio)
  const match = size ? /^(\d+)x(\d+)$/.exec(size) : null
  if (!match) return {}
  return { width: Number(match[1]), height: Number(match[2]) }
}

/** Appends <image:ID> placeholders for reference images; the native API resolves them. */
export function withPromptImages(
  prompt: string,
  references: readonly string[]
): { prompt: string; promptImages?: Record<string, string> } {
  if (!references.length) return { prompt }
  const promptImages: Record<string, string> = {}
  let merged = prompt
  references.forEach((reference, index) => {
    const id = `ref_${index}`
    promptImages[id] = reference
    merged += ` <image:${id}>`
  })
  return { prompt: merged, promptImages }
}

async function fetchJsonOrNull(
  fetchJson: ImageProviderJsonFetch,
  url: string,
  signal?: AbortSignal
): Promise<{ status: number; body?: unknown } | undefined> {
  try {
    return await fetchJson(url, signal ? { signal } : undefined)
  } catch {
    return undefined
  }
}

/**
 * Discovers a provider's image capabilities without any manual configuration:
 * the native /sdcpp/v1/capabilities surface first, then the /sdapi/v1/progress
 * compatibility fallback. Undefined means no progress support was found.
 */
export async function discoverImageProviderCapabilities(
  origin: string,
  fetchJson: ImageProviderJsonFetch,
  signal?: AbortSignal
): Promise<ImageProviderCapabilities | undefined> {
  const native = await fetchJsonOrNull(fetchJson, `${origin}/sdcpp/v1/capabilities`, signal)
  if (native && native.status === 200) {
    const capabilities = parseSdcppCapabilities(native.body)
    if (capabilities) return capabilities
  }
  const sdapi = await fetchJsonOrNull(fetchJson, `${origin}/sdapi/v1/progress`, signal)
  if (sdapi && sdapi.status === 200 && isSdapiProgressPayload(sdapi.body)) {
    return {
      nativeJobs: false,
      sdapiProgress: true,
      preview: typeof (sdapi.body as Record<string, unknown>).current_image === 'string',
      cancel: false,
      supportedModes: [],
      previewModes: [],
    }
  }
  return undefined
}

/** Re-probe delay after a failed discovery. */
export const IMAGE_CAPABILITIES_RETRY_MS = 5_000

const capabilityCache = new Map<string, { expiresAt: number; capabilities?: ImageProviderCapabilities }>()
/** Last successful discovery per origin; survives cache expiry, seeded by the host across restarts. */
const lastKnownCapabilities = new Map<string, ImageProviderCapabilities>()

/** Lets the host restore a persisted last-known answer (e.g. after an app reload). */
export function seedImageProviderCapabilities(origin: string, capabilities: ImageProviderCapabilities): void {
  if (!lastKnownCapabilities.has(origin)) lastKnownCapabilities.set(origin, capabilities)
}

/** The last successful discovery for an origin, if any. */
export function getLastKnownImageProviderCapabilities(origin: string): ImageProviderCapabilities | undefined {
  return lastKnownCapabilities.get(origin)
}
const capabilityRequests = new Map<string, Promise<ImageProviderCapabilities | undefined>>()

/** Cached automatic discovery per origin, with in-flight deduplication. */
export function getCachedImageProviderCapabilities(
  origin: string,
  createFetch: () => Promise<ImageProviderJsonFetch>,
  signal?: AbortSignal
): Promise<ImageProviderCapabilities | undefined> {
  const cached = capabilityCache.get(origin)
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.capabilities)
  const pending = capabilityRequests.get(origin)
  if (pending) return pending
  const request = (async () => {
    try {
      const discovered = await discoverImageProviderCapabilities(origin, await createFetch(), signal)
      if (discovered) {
        lastKnownCapabilities.set(origin, discovered)
        capabilityCache.set(origin, { expiresAt: Date.now() + IMAGE_CAPABILITIES_CACHE_TTL_MS, capabilities: discovered })
        return discovered
      }
      // A busy engine (long render, model load) can miss the probe. Keep the
      // last good answer rather than collapsing the settings to a generic
      // profile, and re-probe soon instead of caching the miss for a minute.
      const fallback = lastKnownCapabilities.get(origin)
      capabilityCache.set(origin, { expiresAt: Date.now() + IMAGE_CAPABILITIES_RETRY_MS, capabilities: fallback })
      return fallback
    } finally {
      capabilityRequests.delete(origin)
    }
  })()
  capabilityRequests.set(origin, request)
  return request
}

export function invalidateImageProviderCapabilities(origin?: string): void {
  if (origin === undefined) capabilityCache.clear()
  else capabilityCache.delete(origin)
}

/** Fire-and-forget discovery used when a provider is detected, added, or connected. */
export function warmImageProviderCapabilities(
  origin: string,
  createFetch: () => Promise<ImageProviderJsonFetch>
): void {
  void getCachedImageProviderCapabilities(origin, createFetch).catch(() => undefined)
}

function responseError(response: { status: number; body?: unknown }): Error {
  const body = isRecord(response.body) ? response.body : undefined
  const error = isRecord(body?.error) ? body.error : undefined
  const message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof body?.error === 'string' && body.error) ||
    `Image provider responded with HTTP ${response.status}`
  const code = typeof error?.code === 'string' ? error.code : undefined
  const wrapped = new Error(message)
  if (code) (wrapped as Error & { code?: string }).code = code
  return wrapped
}

function toJobSnapshot(job: unknown): ImageGenerationJobSnapshot {
  const record = isRecord(job) ? job : {}
  const progress = isRecord(record.progress) ? record.progress : undefined
  const preview = isRecord(record.preview) ? record.preview : undefined
  const result = isRecord(record.result) ? record.result : undefined
  const images =
    Array.isArray(result?.images)
      ? result.images
          .filter((image): image is Record<string, unknown> => isRecord(image) && typeof image.b64_json === 'string')
          .map((image) => {
            const format = typeof result?.output_format === 'string' ? result.output_format : 'png'
            const mediaType = format.includes('/') ? format : `image/${format}`
            return `data:${mediaType};base64,${image.b64_json}`
          })
      : undefined
  const error = isRecord(record.error) ? record.error : undefined
  return {
    status: typeof record.status === 'string' ? record.status : 'unknown',
    queuePosition: typeof record.queue_position === 'number' ? record.queue_position : undefined,
    progress: progress
      ? {
          stage: typeof progress.stage === 'string' ? progress.stage : undefined,
          detail: typeof progress.detail === 'string' ? progress.detail : undefined,
          pass: typeof progress.pass === 'number' ? progress.pass : undefined,
          completed: typeof progress.completed === 'number' ? progress.completed : null,
          total: typeof progress.total === 'number' ? progress.total : null,
          unit: typeof progress.unit === 'string' ? progress.unit : null,
          stageElapsedMs: typeof progress.stage_elapsed_ms === 'number' ? progress.stage_elapsed_ms : undefined,
          elapsedMs: typeof progress.elapsed_ms === 'number' ? progress.elapsed_ms : undefined,
        }
      : undefined,
    preview: preview
      ? {
          pass: typeof preview.pass === 'number' ? preview.pass : undefined,
          step: typeof preview.step === 'number' ? preview.step : undefined,
          totalSteps: typeof preview.total_steps === 'number' ? preview.total_steps : undefined,
          b64Json: typeof preview.b64_json === 'string' ? preview.b64_json : undefined,
        }
      : undefined,
    images: images?.length ? images : undefined,
    error: error
      ? {
          code: typeof error.code === 'string' ? error.code : undefined,
          message: typeof error.message === 'string' ? error.message : undefined,
        }
      : undefined,
  }
}

/**
 * Maps unified parameter values onto native stable-diffusion.cpp request
 * fields (see examples/server/api.md). Only keys the engine schema defines are
 * written; unknown keys are dropped so unsupported parameters are never sent.
 */
function applyUnifiedParameters(
  body: Record<string, unknown>,
  parameters: ImageParameterValues | undefined,
  capabilities: ImageProviderCapabilities
): void {
  if (!parameters) return
  const seed = parameters[IMAGE_PARAMETER.seed]
  if (typeof seed === 'number') body.seed = Math.trunc(seed)

  const sampleParams: Record<string, unknown> = {}
  const guidance: Record<string, unknown> = {}
  const steps = parameters[IMAGE_PARAMETER.sampleSteps]
  if (typeof steps === 'number') sampleParams.sample_steps = Math.trunc(steps)
  const sampler = parameters[IMAGE_PARAMETER.sampler]
  if (typeof sampler === 'string' && capabilities.samplers?.includes(sampler)) sampleParams.sample_method = sampler
  const scheduler = parameters[IMAGE_PARAMETER.scheduler]
  if (
    typeof scheduler === 'string' &&
    scheduler !== '(server default)' &&
    capabilities.schedulers?.includes(scheduler)
  ) {
    sampleParams.scheduler = scheduler
  }
  const cfgScale = parameters[IMAGE_PARAMETER.cfgScale]
  if (typeof cfgScale === 'number') guidance.txt_cfg = cfgScale
  const distilledGuidance = parameters[IMAGE_PARAMETER.distilledGuidance]
  if (typeof distilledGuidance === 'number') guidance.distilled_guidance = distilledGuidance
  if (Object.keys(guidance).length) sampleParams.guidance = guidance
  if (Object.keys(sampleParams).length) body.sample_params = sampleParams

  const clipSkip = parameters[IMAGE_PARAMETER.clipSkip]
  if (typeof clipSkip === 'number') body.clip_skip = Math.trunc(clipSkip)
  const denoiseStrength = parameters[IMAGE_PARAMETER.denoiseStrength]
  if (typeof denoiseStrength === 'number') body.strength = denoiseStrength

  const outputFormat = parameters[IMAGE_PARAMETER.outputFormat]
  if (typeof outputFormat === 'string' && capabilities.outputFormats?.includes(outputFormat)) {
    body.output_format = outputFormat
  }
  const outputCompression = parameters[IMAGE_PARAMETER.outputCompression]
  if (typeof outputCompression === 'number') {
    body.output_compression = Math.min(100, Math.max(0, Math.round(outputCompression)))
  }

  // Hires fix: a second, upscaled refine pass inside the same job.
  const upscaler = parameters[IMAGE_PARAMETER.hiresUpscaler]
  if (capabilities.hires && isHiresEnabled(parameters) && typeof upscaler === 'string') {
    if (hiresUpscalerNames(capabilities).includes(upscaler)) {
      const hires: Record<string, unknown> = { enabled: true, upscaler }
      const scale = parameters[IMAGE_PARAMETER.hiresScale]
      if (typeof scale === 'number') hires.scale = Math.min(4, Math.max(1, scale))
      const denoise = parameters[IMAGE_PARAMETER.hiresDenoise]
      if (typeof denoise === 'number') hires.denoising_strength = Math.min(1, Math.max(0, denoise))
      const hiresSteps = parameters[IMAGE_PARAMETER.hiresSteps]
      // 0 reuses the base step count on the engine side.
      if (typeof hiresSteps === 'number' && hiresSteps > 0) hires.steps = Math.trunc(hiresSteps)
      body.hires = hires
    }
  }

  const loraName = parameters[IMAGE_PARAMETER.loraName]
  if (typeof loraName === 'string' && loraName) {
    // Structured LoRA selection only; prompt-embedded <lora:...> tags are ignored.
    const lora = capabilities.loras?.find((entry) => entry.name === loraName)
    if (lora) {
      const strength = parameters[IMAGE_PARAMETER.loraStrength]
      body.lora = [{ path: lora.path, ...(typeof strength === 'number' ? { multiplier: strength } : {}) }]
    }
  }
}

/**
 * Native async job client for engines exposing the stable-diffusion.cpp
 * /sdcpp/v1 surface. Isolated here so no consumer imports sdcpp specifics.
 */
export function createSdcppImageJobClient(
  origin: string,
  fetchJson: ImageProviderJsonFetch,
  capabilities: ImageProviderCapabilities
): ImageGenerationJobClient {
  return {
    capabilities,
    async submit(request, signal) {
      const body: Record<string, unknown> = { prompt: request.prompt }
      if (request.negativePrompt) body.negative_prompt = request.negativePrompt
      if (request.width) body.width = request.width
      if (request.height) body.height = request.height
      if (request.count && request.count > 1) body.batch_count = request.count
      if (request.promptImages) body.prompt_images = request.promptImages
      if (request.initImage) body.init_image = request.initImage
      const previewMode = selectPreviewMode(capabilities)
      if (previewMode) body.preview = previewMode
      applyUnifiedParameters(body, request.parameters, capabilities)
      const response = await fetchJson(`${origin}/sdcpp/v1/img_gen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
      if (response.status < 200 || response.status >= 300) throw responseError(response)
      const job = isRecord(response.body) ? response.body : undefined
      const id = job && typeof job.id === 'string' ? job.id : undefined
      if (!id) throw new Error('Image job submission returned no job id')
      return id
    },
    async poll(jobId, signal) {
      const response = await fetchJson(`${origin}/sdcpp/v1/jobs/${encodeURIComponent(jobId)}`, {
        ...(signal ? { signal } : {}),
      })
      if (response.status === 404 || response.status === 410) {
        throw new Error('Image job is no longer available on the provider')
      }
      if (response.status < 200 || response.status >= 300) throw responseError(response)
      return toJobSnapshot(response.body)
    },
    async cancel(jobId) {
      // Repeated cancellation is safe; terminal jobs answer with their status.
      const response = await fetchJson(`${origin}/sdcpp/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
      })
      if (response.status >= 200 && response.status < 300) return
      if (response.status === 404 || response.status === 409 || response.status === 410) return
      throw responseError(response)
    },
  }
}

/** Error code for an engine that has no /sdcpp/v1/upscale endpoint. */
export const UPSCALE_ENDPOINT_MISSING = 'upscale_endpoint_missing'

export interface ImageUpscaleResult {
  /** Upscaled image as a data URL. */
  image: string
  upscaler?: string
  scale?: number
  width?: number
  height?: number
}

/**
 * Upscales a finished image with the engine's ESRGAN model via the synchronous
 * /sdcpp/v1/upscale endpoint (no diffusion, no job). The engine picks its first
 * compatible upscaler unless one is named.
 */
export async function upscaleImageWithSdcpp(
  origin: string,
  fetchJson: ImageProviderJsonFetch,
  request: { image: string; upscaler?: string; outputFormat?: string },
  signal?: AbortSignal
): Promise<ImageUpscaleResult> {
  const body: Record<string, unknown> = { image: request.image, repeats: 1 }
  if (request.upscaler) body.upscaler = request.upscaler
  if (request.outputFormat) body.output_format = request.outputFormat
  const missingEndpoint = () => {
    const error = new Error(
      'This sd-server build has no standalone upscale endpoint (/sdcpp/v1/upscale). Update stable-diffusion.cpp to current master.'
    ) as Error & { code?: string }
    error.code = UPSCALE_ENDPOINT_MISSING
    return error
  }
  let response: Awaited<ReturnType<ImageProviderJsonFetch>>
  try {
    response = await fetchJson(`${origin}/sdcpp/v1/upscale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    // Some host transports throw on non-2xx instead of returning the status.
    if (error instanceof Error && /\b(404|405)\b/.test(error.message)) throw missingEndpoint()
    throw error
  }
  if (response.status === 404 || response.status === 405) throw missingEndpoint()
  if (response.status < 200 || response.status >= 300) throw responseError(response)
  const result = isRecord(response.body) ? response.body : {}
  const first = Array.isArray(result.images) ? result.images.find(isRecord) : undefined
  const b64 = first && typeof first.b64_json === 'string' ? first.b64_json : undefined
  if (!b64) throw new Error('Upscale returned no image')
  const format = typeof result.output_format === 'string' ? result.output_format : 'png'
  return {
    image: `data:${format.includes('/') ? format : `image/${format}`};base64,${b64}`,
    upscaler: typeof result.upscaler === 'string' ? result.upscaler : undefined,
    scale: numberOrUndefined(result.scale),
    width: numberOrUndefined(result.width),
    height: numberOrUndefined(result.height),
  }
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function isAbortSignal(signal: AbortSignal | undefined): boolean {
  return typeof signal?.aborted === 'boolean'
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

/**
 * Polls an AUTOMATIC1111-style /sdapi/v1/progress endpoint while a synchronous
 * generation runs. Returns an idempotent stop function; polling also ends on
 * abort and after a bounded run of consecutive transport errors.
 */
export const SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS = 5

export function createSdapiProgressWatcher(
  origin: string,
  fetchJson: ImageProviderJsonFetch,
  context: ImageProgressPollContext & { intervalMs?: number }
): () => void {
  const intervalMs = context.intervalMs ?? IMAGE_PROGRESS_POLL_INTERVAL_MS
  let stopped = false
  void (async () => {
    let consecutiveErrors = 0
    while (!stopped && !(isAbortSignal(context.signal) && context.signal.aborted)) {
      try {
        const response = await fetchJson(`${origin}/sdapi/v1/progress`, context.signal ? { signal: context.signal } : undefined)
        if (!stopped && response.status === 200 && response.body !== undefined) {
          const update = parseSdapiProgressPayload(response.body)
          if (update) context.onProgress(update)
          consecutiveErrors = 0
        } else {
          // Non-200 answers carry no telemetry either; count them as errors.
          consecutiveErrors += 1
        }
      } catch {
        // Transient transport errors must not kill monitoring, but a bounded
        // consecutive failure run stops the polling instead of retrying forever.
        consecutiveErrors += 1
      }
      if (stopped || (isAbortSignal(context.signal) && context.signal.aborted)) break
      if (consecutiveErrors >= SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS) break
      await delay(intervalMs, context.signal)
    }
  })()
  return () => {
    stopped = true
  }
}