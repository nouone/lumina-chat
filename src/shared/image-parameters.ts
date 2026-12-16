/**
 * Unified, model-agnostic image generation parameter schema.
 *
 * Shared UI components and the application service exchange one normalized
 * vocabulary of parameter keys. Which keys exist for a given provider/model is
 * resolved from native capability discovery when available (stable-diffusion.cpp
 * advertises samplers, schedulers, LoRAs, limits and defaults) and from
 * documented capability profiles otherwise. Nothing here hardcodes a specific
 * engine's assumptions into consumers: profiles only declare what a family is
 * known to support, and detection overrides or extends them.
 *
 * @see https://github.com/leejet/stable-diffusion.cpp/blob/master/examples/server/api.md
 */

import { getImageModelFamily, getRatioOptionsForModel } from './providers/definitions/image-models'
import { ModelProviderEnum } from './types'

/**
 * Common aspect ratios offered when a provider accepts an aspect ratio and
 * derives dimensions itself (native engines: the client syncs width/height to
 * the selected ratio, preserving the pixel area of the current values).
 */
export const IMAGE_ASPECT_RATIOS: readonly string[] = [
  'auto',
  '1:1',
  '3:2',
  '2:3',
  '4:3',
  '3:4',
  '16:9',
  '9:16',
  '21:9',
]

export type ImageParameterKind = 'text' | 'number' | 'select'

export interface ImageParameterDefinition {
  key: string
  kind: ImageParameterKind
  /** English source string, used as the i18n key. */
  label: string
  /** 'basic' controls stay in the compact panel; 'advanced' collapses by default. */
  section: 'basic' | 'advanced'
  defaultValue?: string | number
  min?: number
  max?: number
  step?: number
  /** Allowed values for select parameters. */
  values?: readonly string[]
  /** Another parameter key that must carry a value before this one applies. */
  dependsOn?: string
  /** Only meaningful while reference images are attached (image-to-image). */
  requiresReferences?: boolean
}

/** User-chosen values, keyed by ImageParameterDefinition.key. */
export type ImageParameterValues = Record<string, string | number>

/**
 * Capability data a provider can advertise natively. Optional everywhere:
 * absent fields fall back to documented profile defaults, never to guesses.
 */
export interface DetectedImageCapabilities {
  nativeJobs?: boolean
  samplers?: readonly string[]
  schedulers?: readonly string[]
  loras?: readonly { name: string; path: string }[]
  limits?: {
    minWidth?: number
    maxWidth?: number
    minHeight?: number
    maxHeight?: number
    maxBatchCount?: number
    /** Per-axis output limit of the standalone upscale. */
    maxUpscaleWidth?: number
    maxUpscaleHeight?: number
  }
  /** Width/height increment declared by the active recipe (size_multiple). */
  sizeMultiple?: number
  outputFormats?: readonly string[]
  /** Name and path of the model file the engine has loaded (for flavor detection). */
  loadedModel?: string
  /** The engine can run a second, upscaled "hires fix" pass in the same job. */
  hires?: boolean
  /** Upscalers the engine accepts for the hires pass (built-in filters, latent modes, ESRGAN models). */
  upscalers?: readonly { name: string; model?: boolean; imageUpscale?: boolean }[]
  /** A standalone ESRGAN upscale (no diffusion) is available for finished images. */
  imageUpscale?: boolean
  /** Feature flags for the active model, e.g. clip_skip, img2img, lora. */
  generationFeatures?: Record<string, boolean>
  /** Server-side defaults for the active model, normalized to this schema. */
  defaults?: {
    width?: number
    height?: number
    sampleMethod?: string
    sampleSteps?: number
    scheduler?: string
    txtCfg?: number
    distilledGuidance?: number
    clipSkip?: number
    strength?: number
    seed?: number
    batchCount?: number
    outputFormat?: string
    outputCompression?: number
    hires?: {
      enabled?: boolean
      upscaler?: string
      scale?: number
      steps?: number
      denoisingStrength?: number
    }
  }
}

export type ImageParameterProviderKind =
  | 'sdcpp'
  | 'chatboxai'
  | 'openai'
  | 'dall-e-2'
  | 'dall-e-3'
  | 'gemini'
  | 'unknown'

export interface ResolvedImageParameters {
  providerKind: ImageParameterProviderKind
  definitions: ImageParameterDefinition[]
  /** Effective defaults for a fresh settings panel; every definition has one
   * unless the engine deliberately leaves it unset (omitted = server default). */
  defaults: ImageParameterValues
  /** Model file the engine reports as loaded; more reliable than the configured model ID. */
  loadedModel?: string
}

/** Unified parameter keys. Providers map these onto their native request fields. */
export const IMAGE_PARAMETER = {
  negativePrompt: 'negativePrompt',
  aspectRatio: 'aspectRatio',
  width: 'width',
  height: 'height',
  sampleSteps: 'sampleSteps',
  cfgScale: 'cfgScale',
  distilledGuidance: 'distilledGuidance',
  sampler: 'sampler',
  scheduler: 'scheduler',
  seed: 'seed',
  batchCount: 'batchCount',
  outputFormat: 'outputFormat',
  outputCompression: 'outputCompression',
  clipSkip: 'clipSkip',
  denoiseStrength: 'denoiseStrength',
  loraName: 'loraName',
  loraStrength: 'loraStrength',
  hiresUpscaler: 'hiresUpscaler',
  hiresScale: 'hiresScale',
  hiresSteps: 'hiresSteps',
  hiresDenoise: 'hiresDenoise',
} as const

/** Upscaler selection meaning "no hires pass". */
export const HIRES_OFF = 'Off'

/**
 * Built-in hires upscalers every stable-diffusion.cpp server accepts. Used only
 * when the engine advertises hires support without listing its upscalers.
 */
export const BUILT_IN_HIRES_UPSCALERS: readonly string[] = [
  'Latent',
  'Latent (bicubic antialiased)',
  'Lanczos',
  'Nearest',
]

/** Upscaler names offered for the hires pass, model-backed ones (ESRGAN etc.) first. */
export function hiresUpscalerNames(detected: Pick<DetectedImageCapabilities, 'upscalers'> | undefined): string[] {
  const advertised = (detected?.upscalers ?? []).filter((entry) => entry.name && entry.name !== 'None')
  if (!advertised.length) return [...BUILT_IN_HIRES_UPSCALERS]
  const models = advertised.filter((entry) => entry.model).map((entry) => entry.name)
  const builtIns = advertised.filter((entry) => !entry.model).map((entry) => entry.name)
  return [...models, ...builtIns]
}

/** Seed value meaning "ask the provider for a random seed". */
export const RANDOM_SEED = -1

/** Aspect-ratio selection meaning "user typed custom dimensions". */
export const CUSTOM_RATIO = 'custom'

/**
 * Model flavors for preset behavior, detected from the model name.
 * SD1.5 and SDXL differ in base resolution and defaults; Turbo/Lightning and
 * Flux are distilled models with different guidance semantics.
 */
export type ImageModelFlavor = 'sd15' | 'sdxl' | 'turbo' | 'lightning' | 'flux' | 'unknown'

export function detectImageModelFlavor(modelId: string): ImageModelFlavor {
  const id = modelId.toLowerCase()
  if (id.includes('flux')) return 'flux'
  if (id.includes('turbo')) return 'turbo'
  if (id.includes('lightning')) return 'lightning'
  // Few-step distilled families: Krea 2 (Turbo-based merges such as Krea Noct),
  // Hyper-SD, LCM and DMD2 all want a handful of steps at low CFG.
  if (/krea|hyper[-_ ]?sd|\blcm\b|lcm[-_]|dmd2?\b|dmd[-_]/.test(id)) return 'turbo'
  if (id.includes('sdxl') || /-xl\b/.test(id) || id.includes('xl ')) return 'sdxl'
  if (id.includes('sd1.5') || id.includes('sd15') || id.includes('1.5') || id.includes('1-5')) return 'sd15'
  return 'unknown'
}

/**
 * Flavor from the engine's reported model file when known, falling back to the
 * configured model ID (which is often a generic label like "Stable Diffusion 1.5").
 */
export function resolveImageModelFlavor(modelId: string, loadedModel?: string): ImageModelFlavor {
  if (loadedModel) {
    const fromEngine = detectImageModelFlavor(loadedModel)
    if (fromEngine !== 'unknown') return fromEngine
  }
  return detectImageModelFlavor(modelId)
}

/** Model-appropriate base resolution: 512 for SD1.5, 1024 otherwise. */
export function baseResolutionForFlavor(flavor: ImageModelFlavor): number {
  return flavor === 'sd15' ? 512 : 1024
}

/** Dimension increment: 8 for Flux (and other latent-DiT models), 64 otherwise. */
export function dimensionStepForFlavor(flavor: ImageModelFlavor): number {
  return flavor === 'flux' ? 8 : 64
}

/** Clamps and snaps dimensions on commit (blur/Enter), never mid-typing. */
export function snapDimensions(
  width: number | undefined,
  height: number | undefined,
  step: number,
  limits: NonNullable<DetectedImageCapabilities['limits']>
): { width: number; height: number } {
  const snap = (value: number, fallback: number, min?: number, max?: number): number => {
    const finite = Number.isFinite(value) ? value : fallback
    const snapped = Math.round(finite / step) * step
    return Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.max(min ?? 1, snapped))
  }
  return {
    width: snap(width ?? 1024, 1024, limits.minWidth, limits.maxWidth),
    height: snap(height ?? 1024, 1024, limits.minHeight, limits.maxHeight),
  }
}

export interface ImageModelRecommendation {
  values: ImageParameterValues
  /** Short plain-English guidance shown with the recommendation. */
  hint?: string
  /** CFG does not apply to this model; disable its control. */
  disableCfg?: boolean
  /** Negative prompting does not apply; disable its control. */
  disableNegativePrompt?: boolean
}

/** Recommended sampling settings per flavor (applied only on user consent). */
export function recommendedSettingsForFlavor(flavor: ImageModelFlavor): ImageModelRecommendation {
  switch (flavor) {
    case 'turbo':
    case 'lightning':
      return {
        values: { sampleSteps: 8, cfgScale: 2 },
        hint: 'Few-step distilled model: about 8 steps at CFG 1–2.5. More steps or higher CFG overcook it.',
      }
    case 'flux':
      return {
        values: { sampleSteps: 28, distilledGuidance: 3.5 },
        hint: 'Flux uses distilled guidance; CFG and negative prompt do not apply.',
        disableCfg: true,
        disableNegativePrompt: true,
      }
    case 'sd15':
      return { values: { sampleSteps: 28, cfgScale: 7 } }
    case 'sdxl':
      return { values: { sampleSteps: 28, cfgScale: 7 } }
    default:
      return { values: { sampleSteps: 25, cfgScale: 7 } }
  }
}

export const BUILT_IN_PRESET_NAMES = ['Fast', 'Balanced', 'Quality'] as const

/** Built-in presets per flavor; values are merged onto current settings, then validated. */
export function builtInPresetValues(name: string, flavor: ImageModelFlavor): ImageParameterValues | undefined {
  if (flavor === 'turbo' || flavor === 'lightning') {
    if (name === 'Fast') return { sampleSteps: 4, cfgScale: 1.5 }
    if (name === 'Balanced') return { sampleSteps: 8, cfgScale: 2 }
    if (name === 'Quality') return { sampleSteps: 12, cfgScale: 2 }
    return undefined
  }
  if (flavor === 'flux') {
    if (name === 'Fast') return { sampleSteps: 20, distilledGuidance: 2.5 }
    if (name === 'Balanced') return { sampleSteps: 24, distilledGuidance: 3.5 }
    if (name === 'Quality') return { sampleSteps: 30, distilledGuidance: 3.5 }
    return undefined
  }
  if (name === 'Fast') return { sampleSteps: 15, cfgScale: 7 }
  if (name === 'Balanced') return { sampleSteps: 25, cfgScale: 7 }
  if (name === 'Quality') return { sampleSteps: 40, cfgScale: 7 }
  return undefined
}

export function imageSettingsKey(provider: string, modelId: string): string {
  return `${provider}::${modelId}`
}

function number(
  key: string,
  label: string,
  section: 'basic' | 'advanced',
  options: {
    min?: number
    max?: number
    step?: number
    defaultValue?: number
    dependsOn?: string
    requiresReferences?: boolean
  } = {}
): ImageParameterDefinition {
  return { key, kind: 'number', label, section, ...options }
}

function select(
  key: string,
  label: string,
  section: 'basic' | 'advanced',
  values: readonly string[],
  defaultValue?: string,
  dependsOn?: string
): ImageParameterDefinition {
  return { key, kind: 'select', label, section, values, ...(defaultValue !== undefined ? { defaultValue } : {}), ...(dependsOn ? { dependsOn } : {}) }
}

function text(key: string, label: string, section: 'basic' | 'advanced'): ImageParameterDefinition {
  return { key, kind: 'text', label, section }
}

/**
 * Native (stable-diffusion.cpp family) parameters, driven entirely by the
 * advertised capability payload. A control appears only when the server says
 * the active model supports it, and its range, options and default come from
 * the advertisement, never from client-side family assumptions.
 */
function resolveSdcppParameters(detected: DetectedImageCapabilities): ResolvedImageParameters {
  const definitions: ImageParameterDefinition[] = []
  const defaults: ImageParameterValues = {}
  const features = detected.generationFeatures ?? {}
  const serverDefaults = detected.defaults ?? {}
  const limits = detected.limits ?? {}
  const minWidth = limits.minWidth ?? 64
  const maxWidth = limits.maxWidth ?? 4096
  const minHeight = limits.minHeight ?? 64
  const maxHeight = limits.maxHeight ?? 4096
  const maxBatchCount = limits.maxBatchCount ?? 8
  const sizeMultiple = detected.sizeMultiple && detected.sizeMultiple > 0 ? detected.sizeMultiple : 8

  // Negative prompt is part of the native request schema for every mode.
  definitions.push(text(IMAGE_PARAMETER.negativePrompt, 'Negative Prompt', 'basic'))

  // Aspect ratio is a client convenience for native engines: selecting a ratio
  // syncs width/height from the model's base resolution, and explicit
  // dimensions win on the service side. 'custom' marks hand-typed dimensions.
  // Default 'auto' leaves the server's own sizing untouched.
  definitions.push(
    select(IMAGE_PARAMETER.aspectRatio, 'Aspect Ratio', 'basic', [...IMAGE_ASPECT_RATIOS, CUSTOM_RATIO], 'auto')
  )

  // Resolution dimensions are part of the native request schema whenever the
  // engine advertises a mode; ranges and increments come from detection.
  // Without server defaults the fields stay empty and are omitted on submit,
  // so the server applies its own defaults.
  definitions.push(
    number(IMAGE_PARAMETER.width, 'Width', 'basic', { min: minWidth, max: maxWidth, step: sizeMultiple, ...(serverDefaults.width !== undefined ? { defaultValue: serverDefaults.width } : {}) }),
    number(IMAGE_PARAMETER.height, 'Height', 'basic', { min: minHeight, max: maxHeight, step: sizeMultiple, ...(serverDefaults.height !== undefined ? { defaultValue: serverDefaults.height } : {}) })
  )

  definitions.push(
    number(IMAGE_PARAMETER.sampleSteps, 'Sampling Steps', 'basic', {
      min: 1,
      max: 1000,
      step: 1,
      ...(serverDefaults.sampleSteps !== undefined ? { defaultValue: serverDefaults.sampleSteps } : {}),
    }),
    number(IMAGE_PARAMETER.seed, 'Seed', 'basic', { min: RANDOM_SEED, max: 2147483647, step: 1, defaultValue: RANDOM_SEED }),
    number(IMAGE_PARAMETER.batchCount, 'Batch Count', 'basic', { min: 1, max: maxBatchCount, step: 1, defaultValue: 1 })
  )
  if (serverDefaults.txtCfg !== undefined) {
    definitions.push(
      number(IMAGE_PARAMETER.cfgScale, 'CFG Scale', 'advanced', { min: 0, max: 30, step: 0.5, defaultValue: serverDefaults.txtCfg })
    )
  }
  if (features.distilled_guidance) {
    definitions.push(
      number(IMAGE_PARAMETER.distilledGuidance, 'Distilled Guidance', 'advanced', {
        min: 0,
        max: 20,
        step: 0.1,
        ...(serverDefaults.distilledGuidance !== undefined ? { defaultValue: serverDefaults.distilledGuidance } : {}),
      })
    )
  }
  if (detected.samplers?.length) {
    definitions.push(select(IMAGE_PARAMETER.sampler, 'Sampler', 'advanced', detected.samplers, serverDefaults.sampleMethod))
  }
  if (detected.schedulers?.length) {
    definitions.push(
      select(IMAGE_PARAMETER.scheduler, 'Scheduler', 'advanced', ['(server default)', ...detected.schedulers], serverDefaults.scheduler ?? '(server default)')
    )
  }
  if (features.clip_skip) {
    // -1 keeps the engine's own model default; manual entry is 1-4.
    definitions.push(
      number(IMAGE_PARAMETER.clipSkip, 'CLIP Skip', 'advanced', { min: -1, max: 4, step: 1, defaultValue: serverDefaults.clipSkip ?? -1 })
    )
  }
  if (features.img2img) {
    definitions.push(
      number(IMAGE_PARAMETER.denoiseStrength, 'Denoising Strength', 'advanced', {
        min: 0,
        max: 1,
        step: 0.05,
        defaultValue: serverDefaults.strength ?? 0.75,
        requiresReferences: true,
      })
    )
  }
  const loras = detected.loras ?? []
  if (features.lora && loras.length) {
    definitions.push(select(IMAGE_PARAMETER.loraName, 'LoRA', 'advanced', loras.map((lora) => lora.name)))
    definitions.push(
      number(IMAGE_PARAMETER.loraStrength, 'LoRA Strength', 'advanced', {
        min: 0,
        max: 2,
        step: 0.05,
        defaultValue: 1,
        dependsOn: IMAGE_PARAMETER.loraName,
      })
    )
  }
  if (detected.hires) {
    // Hires fix: the engine renders at the base size, upscales, then refines in
    // a second pass inside the same job. Off by default unless the server says
    // otherwise; the follow-up controls appear only once an upscaler is chosen.
    const upscalerNames = hiresUpscalerNames(detected)
    const hiresDefaults = serverDefaults.hires ?? {}
    const defaultUpscaler =
      hiresDefaults.enabled && hiresDefaults.upscaler && upscalerNames.includes(hiresDefaults.upscaler)
        ? hiresDefaults.upscaler
        : HIRES_OFF
    // Model upscalers (ESRGAN) keep detail best at a light refine; latent
    // upscaling needs a stronger second pass to clean up.
    definitions.push(
      select(IMAGE_PARAMETER.hiresUpscaler, 'Upscaler', 'advanced', [HIRES_OFF, ...upscalerNames], defaultUpscaler),
      number(IMAGE_PARAMETER.hiresScale, 'Upscale By', 'advanced', {
        min: 1,
        max: 4,
        step: 0.25,
        defaultValue: hiresDefaults.scale ?? 2,
        dependsOn: IMAGE_PARAMETER.hiresUpscaler,
      }),
      number(IMAGE_PARAMETER.hiresDenoise, 'Refine Strength', 'advanced', {
        min: 0,
        max: 1,
        step: 0.05,
        defaultValue: hiresDefaults.denoisingStrength ?? 0.45,
        dependsOn: IMAGE_PARAMETER.hiresUpscaler,
      }),
      number(IMAGE_PARAMETER.hiresSteps, 'Refine Steps', 'advanced', {
        min: 0,
        max: 150,
        step: 1,
        defaultValue: hiresDefaults.steps ?? 0,
        dependsOn: IMAGE_PARAMETER.hiresUpscaler,
      })
    )
  }

  const outputFormats = detected.outputFormats?.length ? detected.outputFormats : ['png', 'jpeg', 'webp']
  definitions.push(
    select(IMAGE_PARAMETER.outputFormat, 'Output Format', 'advanced', outputFormats, serverDefaults.outputFormat ?? 'png'),
    number(IMAGE_PARAMETER.outputCompression, 'Output Quality', 'advanced', {
      min: 0,
      max: 100,
      step: 1,
      defaultValue: serverDefaults.outputCompression ?? 100,
    })
  )

  for (const definition of definitions) {
    if (definition.defaultValue !== undefined) defaults[definition.key] = definition.defaultValue
  }
  return {
    providerKind: 'sdcpp',
    definitions,
    defaults,
    ...(detected.loadedModel ? { loadedModel: detected.loadedModel } : {}),
  }
}

/**
 * Documented capability profiles for providers without native discovery.
 * These describe only what the family is known to support; everything else is
 * hidden so the UI never implies an unsupported control.
 */
function resolveProfileParameters(provider: string, modelId: string): ResolvedImageParameters {
  const definitions: ImageParameterDefinition[] = []
  const defaults: ImageParameterValues = {}

  if (provider === ModelProviderEnum.ChatboxAI) {
    return { providerKind: 'chatboxai', definitions, defaults }
  }

  const family = getImageModelFamily(modelId)

  // Documented per-family aspect ratios; the provider maps them onto its
  // native size field. 'auto' keeps the provider's default sizing.
  definitions.push(
    select(IMAGE_PARAMETER.aspectRatio, 'Aspect Ratio', 'basic', getRatioOptionsForModel(modelId), 'auto')
  )
  defaults[IMAGE_PARAMETER.aspectRatio] = 'auto'

  if (family === 'dall-e-3') {
    // DALL-E 3 generates one image per request.
    return { providerKind: 'dall-e-3', definitions, defaults }
  }
  if (family === 'gemini') {
    return { providerKind: 'gemini', definitions, defaults }
  }

  const maxBatch = family === 'dall-e-2' ? 10 : 4
  definitions.push(
    number(IMAGE_PARAMETER.batchCount, 'Batch Count', 'basic', { min: 1, max: maxBatch, step: 1, defaultValue: 1 })
  )
  defaults[IMAGE_PARAMETER.batchCount] = 1
  return {
    providerKind: family === 'dall-e-2' ? 'dall-e-2' : family === 'openai' ? 'openai' : 'unknown',
    definitions,
    defaults,
  }
}

export function resolveImageParameterCapabilities(options: {
  provider: string
  modelId: string
  isCustomProvider?: boolean
  detected?: DetectedImageCapabilities | undefined
}): ResolvedImageParameters {
  const { provider, modelId, detected } = options
  // Native discovery wins whenever it reports an async job engine.
  if (detected?.nativeJobs) return resolveSdcppParameters(detected)
  // Built-in catalogs keep their documented profiles; custom providers without
  // native discovery fall back to the conservative OpenAI-compatible shape.
  return resolveProfileParameters(provider, modelId)
}

function snapToStep(value: number, origin: number, step: number): number {
  const snapped = origin + Math.round((value - origin) / step) * step
  return Number(snapped.toFixed(6))
}

/**
 * Derives width/height for an aspect ratio while preserving the pixel area of
 * the current values (1024x1024 baseline when unset). Results are snapped to
 * the engine's size increment and clamped to its advertised limits. Returns
 * undefined for 'auto' or a malformed ratio.
 */
export function dimensionsForAspectRatio(
  ratio: string,
  baseWidth?: number,
  baseHeight?: number,
  limits?: DetectedImageCapabilities['limits'],
  step?: number
): { width: number; height: number } | undefined {
  if (!ratio || ratio === 'auto') return undefined
  const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(ratio)
  if (!match) return undefined
  const ratioWidth = Number(match[1])
  const ratioHeight = Number(match[2])
  if (!(ratioWidth > 0) || !(ratioHeight > 0)) return undefined
  const area = (baseWidth && baseWidth > 0 ? baseWidth : 1024) * (baseHeight && baseHeight > 0 ? baseHeight : 1024)
  const width = Math.sqrt((area * ratioWidth) / ratioHeight)
  const height = (width * ratioHeight) / ratioWidth
  const increment = step && step > 0 ? step : 1
  const clamp = (value: number, min?: number, max?: number): number => {
    const snapped = Math.round(value / increment) * increment
    return Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.max(min ?? 1, snapped))
  }
  return {
    width: clamp(width, limits?.minWidth, limits?.maxWidth),
    height: clamp(height, limits?.minHeight, limits?.maxHeight),
  }
}

/**
 * Keeps only supported, well-formed values: clamps numbers to their declared
 * range and increment, drops unknown keys and out-of-list selections. Values
 * for keys no definition covers are never passed through to a provider.
 */
export function validateImageParameterValues(
  definitions: readonly ImageParameterDefinition[],
  values: ImageParameterValues | undefined
): ImageParameterValues {
  const validated: ImageParameterValues = {}
  if (!values) return validated
  for (const definition of definitions) {
    const raw = values[definition.key]
    if (raw === undefined || raw === null || raw === '') continue
    if (definition.kind === 'number') {
      const parsed = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(parsed)) continue
      let clamped = Math.min(definition.max ?? Number.MAX_SAFE_INTEGER, Math.max(definition.min ?? -Number.MAX_SAFE_INTEGER, parsed))
      if (definition.step && definition.step > 0) clamped = snapToStep(clamped, definition.min ?? 0, definition.step)
      validated[definition.key] = clamped
    } else if (definition.kind === 'select') {
      const selected = String(raw)
      if (definition.values?.includes(selected)) validated[definition.key] = selected
    } else {
      const trimmed = String(raw).trim()
      if (trimmed) validated[definition.key] = trimmed
    }
  }
  return validated
}

/** Compact reproducibility summary of effective parameters, for record display. */
export function summarizeImageParameters(values: ImageParameterValues | undefined): string | undefined {
  if (!values) return undefined
  const parts: string[] = []
  const width = values[IMAGE_PARAMETER.width]
  const height = values[IMAGE_PARAMETER.height]
  if (typeof width === 'number' && typeof height === 'number') parts.push(`${width}x${height}`)
  const steps = values[IMAGE_PARAMETER.sampleSteps]
  if (typeof steps === 'number' && steps > 0) parts.push(`${steps} steps`)
  const cfg = values[IMAGE_PARAMETER.cfgScale]
  if (typeof cfg === 'number') parts.push(`CFG ${cfg}`)
  const guidance = values[IMAGE_PARAMETER.distilledGuidance]
  if (typeof guidance === 'number') parts.push(`guidance ${guidance}`)
  const sampler = values[IMAGE_PARAMETER.sampler]
  if (typeof sampler === 'string' && sampler) parts.push(sampler)
  const seed = values[IMAGE_PARAMETER.seed]
  if (typeof seed === 'number' && seed > RANDOM_SEED) parts.push(`seed ${seed}`)
  const batch = values[IMAGE_PARAMETER.batchCount]
  if (typeof batch === 'number' && batch > 1) parts.push(`${batch} images`)
  const lora = values[IMAGE_PARAMETER.loraName]
  if (typeof lora === 'string' && lora) parts.push(`LoRA ${lora}`)
  const upscaler = values[IMAGE_PARAMETER.hiresUpscaler]
  if (isHiresEnabled(values)) {
    const scale = values[IMAGE_PARAMETER.hiresScale]
    parts.push(`upscale ${typeof scale === 'number' ? scale : 2}× ${upscaler}`)
  }
  return parts.length ? parts.join(' · ') : undefined
}

/** True when the values select a hires upscaler (anything but Off/empty). */
export function isHiresEnabled(values: ImageParameterValues | undefined): boolean {
  const upscaler = values?.[IMAGE_PARAMETER.hiresUpscaler]
  return typeof upscaler === 'string' && upscaler !== '' && upscaler !== HIRES_OFF
}
