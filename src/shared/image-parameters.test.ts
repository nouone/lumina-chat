import { describe, expect, it } from 'vitest'
import {
  baseResolutionForFlavor,
  builtInPresetValues,
  CUSTOM_RATIO,
  detectImageModelFlavor,
  resolveImageModelFlavor,
  dimensionStepForFlavor,
  dimensionsForAspectRatio,
  IMAGE_ASPECT_RATIOS,
  IMAGE_PARAMETER,
  RANDOM_SEED,
  recommendedSettingsForFlavor,
  resolveImageParameterCapabilities,
  snapDimensions,
  summarizeImageParameters,
  validateImageParameterValues,
  type DetectedImageCapabilities,
} from './image-parameters'

/** Shape closely mirroring the live /sdcpp/v1/capabilities payload. */
const detectedSdcpp: DetectedImageCapabilities = {
  nativeJobs: true,
  samplers: ['euler', 'euler_a', 'dpm++2m'],
  schedulers: ['normal', 'karras', 'exponential'],
  loras: [{ name: 'detail_enhancer', path: 'loras/detail_enhancer.safetensors' }],
  limits: { minWidth: 64, maxWidth: 4096, minHeight: 64, maxHeight: 4096, maxBatchCount: 8 },
  sizeMultiple: 8,
  outputFormats: ['png', 'jpeg', 'webp'],
  generationFeatures: {
    clip_skip: true,
    distilled_guidance: true,
    img2img: true,
    lora: true,
    preview: true,
  },
  defaults: {
    sampleMethod: 'euler',
    sampleSteps: 8,
    txtCfg: 1,
    distilledGuidance: 3.5,
    outputFormat: 'png',
    outputCompression: 100,
  },
}

function definitionKeys(definitions: ReturnType<typeof resolveImageParameterCapabilities>['definitions']): string[] {
  return definitions.map((definition) => definition.key)
}

describe('resolveImageParameterCapabilities', () => {
  it('builds the sdcpp panel from native detection, never from family guesses', () => {
    const resolved = resolveImageParameterCapabilities({
      provider: 'local-sd',
      modelId: 'sd-cpp-local',
      isCustomProvider: true,
      detected: detectedSdcpp,
    })
    expect(resolved.providerKind).toBe('sdcpp')

    const keys = definitionKeys(resolved.definitions)
    expect(keys).toContain(IMAGE_PARAMETER.negativePrompt)
    expect(keys).toContain(IMAGE_PARAMETER.aspectRatio)
    expect(keys).toContain(IMAGE_PARAMETER.width)
    expect(keys).toContain(IMAGE_PARAMETER.height)
    expect(keys).toContain(IMAGE_PARAMETER.sampleSteps)
    expect(keys).toContain(IMAGE_PARAMETER.seed)
    expect(keys).toContain(IMAGE_PARAMETER.batchCount)
    expect(keys).toContain(IMAGE_PARAMETER.cfgScale)
    expect(keys).toContain(IMAGE_PARAMETER.distilledGuidance)
    expect(keys).toContain(IMAGE_PARAMETER.clipSkip)
    expect(keys).toContain(IMAGE_PARAMETER.denoiseStrength)
    expect(keys).toContain(IMAGE_PARAMETER.loraName)
    expect(keys).toContain(IMAGE_PARAMETER.loraStrength)
    expect(keys).toContain(IMAGE_PARAMETER.sampler)
    expect(keys).toContain(IMAGE_PARAMETER.scheduler)
    expect(keys).toContain(IMAGE_PARAMETER.outputFormat)

    const sampler = resolved.definitions.find((d) => d.key === IMAGE_PARAMETER.sampler)
    expect(sampler?.values).toEqual(['euler', 'euler_a', 'dpm++2m'])
    const batch = resolved.definitions.find((d) => d.key === IMAGE_PARAMETER.batchCount)
    expect(batch?.max).toBe(8)
    expect(resolved.defaults[IMAGE_PARAMETER.seed]).toBe(RANDOM_SEED)
    expect(resolved.defaults[IMAGE_PARAMETER.sampleSteps]).toBe(8)
    expect(resolved.defaults[IMAGE_PARAMETER.cfgScale]).toBe(1)

    // Resolution dimensions are always offered for native engines; without
    // server defaults they carry no value and are omitted on submit.
    const aspect = resolved.definitions.find((d) => d.key === IMAGE_PARAMETER.aspectRatio)
    expect(aspect?.section).toBe('basic')
    expect(aspect?.values).toEqual([...IMAGE_ASPECT_RATIOS, CUSTOM_RATIO])
    expect(resolved.defaults[IMAGE_PARAMETER.aspectRatio]).toBe('auto')
    const width = resolved.definitions.find((d) => d.key === IMAGE_PARAMETER.width)
    expect(width?.section).toBe('basic')
    expect(width?.min).toBe(64)
    expect(width?.max).toBe(4096)
    expect(width?.step).toBe(8)
    expect(resolved.defaults[IMAGE_PARAMETER.width]).toBeUndefined()
    expect(resolved.defaults[IMAGE_PARAMETER.height]).toBeUndefined()
  })

  it('seeds resolution defaults from the advertised server values', () => {
    const resolved = resolveImageParameterCapabilities({
      provider: 'local-sd',
      modelId: 'sd-cpp-local',
      isCustomProvider: true,
      detected: { ...detectedSdcpp, defaults: { ...detectedSdcpp.defaults, width: 1024, height: 768 } },
    })
    expect(resolved.defaults[IMAGE_PARAMETER.width]).toBe(1024)
    expect(resolved.defaults[IMAGE_PARAMETER.height]).toBe(768)
  })

  it('hides sdcpp controls whose features or defaults are absent', () => {
    const resolved = resolveImageParameterCapabilities({
      provider: 'local-sd',
      modelId: 'sd-cpp-local',
      isCustomProvider: true,
      detected: {
        nativeJobs: true,
        generationFeatures: {},
        defaults: {},
      },
    })
    const keys = definitionKeys(resolved.definitions)
    expect(keys).not.toContain(IMAGE_PARAMETER.cfgScale)
    expect(keys).not.toContain(IMAGE_PARAMETER.distilledGuidance)
    expect(keys).not.toContain(IMAGE_PARAMETER.clipSkip)
    expect(keys).not.toContain(IMAGE_PARAMETER.denoiseStrength)
    expect(keys).not.toContain(IMAGE_PARAMETER.loraName)
    expect(keys).not.toContain(IMAGE_PARAMETER.sampler)
    // The native schema always carries a negative prompt, aspect ratio,
    // resolution dimensions and the basic controls.
    expect(keys).toContain(IMAGE_PARAMETER.negativePrompt)
    expect(keys).toContain(IMAGE_PARAMETER.aspectRatio)
    expect(keys).toContain(IMAGE_PARAMETER.width)
    expect(keys).toContain(IMAGE_PARAMETER.height)
    expect(keys).toContain(IMAGE_PARAMETER.sampleSteps)
    expect(keys).toContain(IMAGE_PARAMETER.seed)
    expect(keys).toContain(IMAGE_PARAMETER.batchCount)
  })

  it('keeps documented profiles for providers without native discovery', () => {
    const chatbox = resolveImageParameterCapabilities({ provider: 'chatbox-ai', modelId: 'paint' })
    expect(chatbox.providerKind).toBe('chatboxai')
    expect(chatbox.definitions).toEqual([])

    const dalle3 = resolveImageParameterCapabilities({ provider: 'openai', modelId: 'dall-e-3' })
    expect(dalle3.providerKind).toBe('dall-e-3')
    const dalle3Aspect = dalle3.definitions.find((d) => d.key === IMAGE_PARAMETER.aspectRatio)
    expect(dalle3Aspect?.values).toEqual(['auto', '1:1', '7:4', '4:7'])
    expect(dalle3.defaults[IMAGE_PARAMETER.aspectRatio]).toBe('auto')
    // DALL-E 3 has no resolution controls beyond the ratio-driven sizes.
    expect(definitionKeys(dalle3.definitions)).not.toContain(IMAGE_PARAMETER.width)

    const dalle2 = resolveImageParameterCapabilities({ provider: 'openai', modelId: 'dall-e-2' })
    expect(dalle2.providerKind).toBe('dall-e-2')
    expect(dalle2.definitions.find((d) => d.key === IMAGE_PARAMETER.batchCount)?.max).toBe(10)
    expect(dalle2.definitions.find((d) => d.key === IMAGE_PARAMETER.aspectRatio)?.values).toEqual(['auto', '1:1'])

    const gptImage = resolveImageParameterCapabilities({ provider: 'openai', modelId: 'gpt-image-1' })
    expect(gptImage.providerKind).toBe('openai')
    const batch = gptImage.definitions.find((d) => d.key === IMAGE_PARAMETER.batchCount)
    expect(batch?.min).toBe(1)
    expect(batch?.max).toBe(4)
    expect(gptImage.definitions.find((d) => d.key === IMAGE_PARAMETER.aspectRatio)?.values).toEqual(['auto', '1:1', '3:2', '2:3'])
    // Profiles never imply a negative prompt the API does not accept.
    expect(definitionKeys(gptImage.definitions)).not.toContain(IMAGE_PARAMETER.negativePrompt)

    const gemini = resolveImageParameterCapabilities({ provider: 'gemini', modelId: 'gemini-3-pro-image' })
    expect(gemini.providerKind).toBe('gemini')
    expect(gemini.definitions.find((d) => d.key === IMAGE_PARAMETER.aspectRatio)?.values).toContain('16:9')

    const unknownCustom = resolveImageParameterCapabilities({
      provider: 'my-local-server',
      modelId: 'whatever',
      isCustomProvider: true,
    })
    expect(unknownCustom.providerKind).toBe('unknown')
    expect(definitionKeys(unknownCustom.definitions)).toContain(IMAGE_PARAMETER.batchCount)
    expect(definitionKeys(unknownCustom.definitions)).toContain(IMAGE_PARAMETER.aspectRatio)
  })

  it('lets native detection override a documented profile', () => {
    const resolved = resolveImageParameterCapabilities({
      provider: 'openai',
      modelId: 'gpt-image-1',
      detected: detectedSdcpp,
    })
    expect(resolved.providerKind).toBe('sdcpp')
  })
})

describe('dimensionsForAspectRatio', () => {
  it('preserves the pixel area and snaps to the engine increment', () => {
    const dims = dimensionsForAspectRatio('16:9', 1024, 1024, { minWidth: 64, maxWidth: 4096 }, 8)
    expect(dims).toBeDefined()
    // sqrt(1024*1024 * 16/9) ~= 1365.3 -> snapped to 1368? 1365.31/8=170.66 -> 171*8=1368
    expect(dims!.width).toBe(1368)
    expect(dims!.height).toBe(768)
  })

  it('falls back to a 1024x1024 baseline and clamps to limits', () => {
    expect(dimensionsForAspectRatio('1:1')).toEqual({ width: 1024, height: 1024 })
    const clamped = dimensionsForAspectRatio('16:9', 4096, 4096, { maxWidth: 2048, maxHeight: 2048 }, 1)
    expect(clamped!.width).toBe(2048)
    expect(clamped!.height).toBeLessThanOrEqual(2048)
  })

  it('returns undefined for auto and malformed ratios', () => {
    expect(dimensionsForAspectRatio('auto', 1024, 1024)).toBeUndefined()
    expect(dimensionsForAspectRatio('', 1024, 1024)).toBeUndefined()
    expect(dimensionsForAspectRatio('wide', 1024, 1024)).toBeUndefined()
    expect(dimensionsForAspectRatio('0:0', 1024, 1024)).toBeUndefined()
  })
})

describe('validateImageParameterValues', () => {
  it('clamps numbers, snaps to increments and drops unsupported values', () => {
    const resolved = resolveImageParameterCapabilities({
      provider: 'local-sd',
      modelId: 'sd-cpp-local',
      isCustomProvider: true,
      detected: detectedSdcpp,
    })
    const validated = validateImageParameterValues(resolved.definitions, {
      negativePrompt: '  blurry, low quality  ',
      sampleSteps: 5000,
      seed: -5,
      batchCount: 99,
      cfgScale: 7.3,
      sampler: 'not-advertised',
      outputFormat: 'tiff',
      unknownKey: 42,
    })

    expect(validated[IMAGE_PARAMETER.negativePrompt]).toBe('blurry, low quality')
    expect(validated[IMAGE_PARAMETER.sampleSteps]).toBe(1000)
    expect(validated[IMAGE_PARAMETER.seed]).toBe(RANDOM_SEED)
    expect(validated[IMAGE_PARAMETER.batchCount]).toBe(8)
    // cfgScale step 0.5 snaps 7.3 to 7.5.
    expect(validated[IMAGE_PARAMETER.cfgScale]).toBe(7.5)
    expect(validated[IMAGE_PARAMETER.sampler]).toBeUndefined()
    expect(validated[IMAGE_PARAMETER.outputFormat]).toBeUndefined()
    expect('unknownKey' in validated).toBe(false)
  })

  it('returns an empty object for undefined values', () => {
    expect(validateImageParameterValues([], undefined)).toEqual({})
  })
})

describe('summarizeImageParameters', () => {
  it('renders a compact reproducibility summary', () => {
    expect(
      summarizeImageParameters({
        width: 1024,
        height: 1024,
        sampleSteps: 8,
        cfgScale: 1,
        seed: 42,
        batchCount: 2,
        loraName: 'detail_enhancer',
      })
    ).toBe('1024x1024 · 8 steps · CFG 1 · seed 42 · 2 images · LoRA detail_enhancer')
  })

  it('omits random seeds and returns undefined when empty', () => {
    expect(summarizeImageParameters({ seed: RANDOM_SEED })).toBeUndefined()
    expect(summarizeImageParameters({})).toBeUndefined()
    expect(summarizeImageParameters(undefined)).toBeUndefined()
  })
})

describe('model flavors and presets', () => {
  it('detects flavors from model names', () => {
    expect(detectImageModelFlavor('flux1-dev')).toBe('flux')
    expect(detectImageModelFlavor('sdxl-turbo')).toBe('turbo')
    expect(detectImageModelFlavor('dreamshaper-xl-lightning')).toBe('lightning')
    expect(detectImageModelFlavor('Some-SDXL-1.0')).toBe('sdxl')
    expect(detectImageModelFlavor('v1-5-pruned-emaonly')).toBe('sd15')
    expect(detectImageModelFlavor('mystery-model')).toBe('unknown')
  })

  it('treats few-step distilled families as turbo', () => {
    expect(detectImageModelFlavor('KreaNoct_V4_int8_convrot')).toBe('turbo')
    expect(detectImageModelFlavor('Hyper-SD15-8steps')).toBe('turbo')
    expect(detectImageModelFlavor('dreamshaper_lcm_v7')).toBe('turbo')
    expect(detectImageModelFlavor('sdxl_dmd2')).toBe('turbo')
  })

  it('prefers the engine-reported model file over the configured model ID', () => {
    expect(resolveImageModelFlavor('Stable Diffusion 1.5', 'KreaNoct_V4 /models/KreaNoct_V4.safetensors')).toBe('turbo')
    expect(resolveImageModelFlavor('Stable Diffusion 1.5', 'my-merge /models/my-merge.gguf')).toBe('sd15')
    expect(resolveImageModelFlavor('Stable Diffusion 1.5')).toBe('sd15')
  })

  it('maps flavors to model-appropriate base resolutions', () => {
    expect(baseResolutionForFlavor('sd15')).toBe(512)
    expect(baseResolutionForFlavor('sdxl')).toBe(1024)
    expect(baseResolutionForFlavor('flux')).toBe(1024)
    expect(baseResolutionForFlavor('unknown')).toBe(1024)
  })

  it('steps dimensions by 64, or 8 for Flux', () => {
    expect(dimensionStepForFlavor('flux')).toBe(8)
    expect(dimensionStepForFlavor('sdxl')).toBe(64)
    expect(dimensionStepForFlavor('sd15')).toBe(64)
    expect(dimensionStepForFlavor('unknown')).toBe(64)
  })

  it('snaps and clamps dimensions on commit', () => {
    const snapped = snapDimensions(770, 1024, 64, { minWidth: 64, maxWidth: 4096, minHeight: 64, maxHeight: 4096 })
    expect(snapped).toEqual({ width: 768, height: 1024 })
    const clamped = snapDimensions(770, 1024, 64, { minWidth: 256, maxWidth: 2048, minHeight: 256, maxHeight: 2048 })
    expect(clamped.width).toBe(768)
    const floored = snapDimensions(10, 10, 64, { minWidth: 256, minHeight: 256 })
    expect(floored).toEqual({ width: 256, height: 256 })
    const fluxSnap = snapDimensions(1028, 1024, 8, {})
    expect(fluxSnap).toEqual({ width: 1032, height: 1024 })
  })

  it('recommends flavor-appropriate sampling settings', () => {
    const sdxl = recommendedSettingsForFlavor('sdxl')
    expect(sdxl.values).toEqual({ sampleSteps: 28, cfgScale: 7 })
    const turbo = recommendedSettingsForFlavor('turbo')
    expect(turbo.values).toEqual({ sampleSteps: 8, cfgScale: 2 })
    expect(turbo.hint).toContain('distilled model')
    const flux = recommendedSettingsForFlavor('flux')
    expect(flux.values.distilledGuidance).toBe(3.5)
    expect(flux.disableCfg).toBe(true)
    expect(flux.disableNegativePrompt).toBe(true)
  })

  it('produces built-in presets per flavor', () => {
    expect(builtInPresetValues('Fast', 'sdxl')).toEqual({ sampleSteps: 15, cfgScale: 7 })
    expect(builtInPresetValues('Balanced', 'sdxl')).toEqual({ sampleSteps: 25, cfgScale: 7 })
    expect(builtInPresetValues('Quality', 'sdxl')).toEqual({ sampleSteps: 40, cfgScale: 7 })
    expect(builtInPresetValues('Fast', 'turbo')).toEqual({ sampleSteps: 4, cfgScale: 1.5 })
    expect(builtInPresetValues('Balanced', 'turbo')).toEqual({ sampleSteps: 8, cfgScale: 2 })
    expect(builtInPresetValues('Quality', 'turbo')).toEqual({ sampleSteps: 12, cfgScale: 2 })
    expect(builtInPresetValues('Balanced', 'flux')).toEqual({ sampleSteps: 24, distilledGuidance: 3.5 })
    expect(builtInPresetValues('Nope', 'sdxl')).toBeUndefined()
  })
})