import { describe, expect, it, vi } from 'vitest'
import {
  createSdcppImageJobClient,
  createSdapiProgressWatcher,
  discoverImageProviderCapabilities,
  getCachedImageProviderCapabilities,
  invalidateImageProviderCapabilities,
  parseSdcppCapabilities,
  parseSdapiProgressPayload,
  projectJobSnapshot,
  resolveNativeJobDimensions,
  selectPreviewMode,
  withPromptImages,
  SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS,
  type ImageProviderJsonFetch,
} from './progress'

function responder(routes: Record<string, { status: number; body?: unknown }>): ImageProviderJsonFetch {
  return async (url) => {
    for (const [pattern, response] of Object.entries(routes)) {
      if (url.endsWith(pattern) || url.includes(pattern)) return response
    }
    return { status: 404 }
  }
}

describe('capability parsing', () => {
  it('reads mode-aware sdcpp capabilities including preview and cancellation', () => {
    const capabilities = parseSdcppCapabilities({
      current_mode: 'img_gen',
      supported_modes: ['img_gen', 'vid_gen'],
      features_by_mode: {
        img_gen: { preview: true, cancel_generating: true, cancel_queued: true },
        vid_gen: { preview: false, cancel_generating: false },
      },
      features: { preview: true },
    })
    expect(capabilities).toEqual({
      nativeJobs: true,
      sdapiProgress: false,
      preview: true,
      cancel: true,
      supportedModes: ['img_gen', 'vid_gen'],
      previewModes: [],
    })
  })

  it('falls back to the deprecated top-level mirrors and reports absent features', () => {
    const capabilities = parseSdcppCapabilities({ current_mode: 'img_gen', features: { preview: false } })
    expect(capabilities).toMatchObject({ nativeJobs: true, preview: false, cancel: false, supportedModes: ['img_gen'] })
  })

  it('carries advertised preview modes', () => {
    const capabilities = parseSdcppCapabilities({
      current_mode: 'img_gen',
      features: { preview: true },
      preview_modes: ['none', 'proj', 'vae'],
    })
    expect(capabilities?.previewModes).toEqual(['none', 'proj', 'vae'])
    expect(selectPreviewMode(capabilities!)).toBe('proj')
    expect(selectPreviewMode({ ...capabilities!, previewModes: ['none'] })).toBeUndefined()
    expect(selectPreviewMode({ ...capabilities!, preview: false })).toBeUndefined()
  })

  it('rejects non-object payloads', () => {
    expect(parseSdcppCapabilities(null)).toBeUndefined()
    expect(parseSdcppCapabilities('img_gen')).toBeUndefined()
  })

  it('extracts parameter-affecting data from the full capabilities payload', () => {
    const capabilities = parseSdcppCapabilities({
      current_mode: 'img_gen',
      supported_modes: ['img_gen'],
      features_by_mode: { img_gen: { preview: true, cancel_generating: true } },
      features: { preview: true },
      samplers: ['euler', 'euler_a'],
      schedulers: ['normal', 'karras'],
      loras: [
        { name: 'detail', path: 'loras/detail.safetensors' },
        { name: 42 },
      ],
      limits: { min_width: 64, max_width: 4096, min_height: 64, max_height: 4096, max_batch_count: 8 },
      runtime: { runtime_recipe: { size_multiple: 16 } },
      output_formats_by_mode: { img_gen: ['png', 'jpeg'] },
      generation_features: { clip_skip: true, lora: true, preview: 'yes' },
      defaults_by_mode: {
        img_gen: {
          width: 1024,
          height: 1024,
          clip_skip: 1,
          strength: 0.6,
          seed: -1,
          batch_count: 2,
          output_format: 'png',
          output_compression: 100,
          sample_params: {
            sample_method: 'euler',
            sample_steps: 8,
            scheduler: 'normal',
            guidance: { txt_cfg: 1, distilled_guidance: 3.5 },
          },
        },
      },
    })
    expect(capabilities?.samplers).toEqual(['euler', 'euler_a'])
    expect(capabilities?.schedulers).toEqual(['normal', 'karras'])
    expect(capabilities?.loras).toEqual([{ name: 'detail', path: 'loras/detail.safetensors' }])
    expect(capabilities?.limits).toEqual({
      minWidth: 64,
      maxWidth: 4096,
      minHeight: 64,
      maxHeight: 4096,
      maxBatchCount: 8,
    })
    expect(capabilities?.sizeMultiple).toBe(16)
    expect(capabilities?.outputFormats).toEqual(['png', 'jpeg'])
    expect(capabilities?.generationFeatures).toEqual({ clip_skip: true, lora: true })
    expect(capabilities?.defaults).toEqual({
      width: 1024,
      height: 1024,
      clipSkip: 1,
      strength: 0.6,
      seed: -1,
      batchCount: 2,
      outputFormat: 'png',
      outputCompression: 100,
      sampleMethod: 'euler',
      sampleSteps: 8,
      scheduler: 'normal',
      txtCfg: 1,
      distilledGuidance: 3.5,
    })
  })
})

describe('sdapi progress parsing', () => {
  it('projects an active task with step telemetry, ETA and preview', () => {
    const update = parseSdapiProgressPayload({
      progress: 0.5,
      state: { job: 'sdapi', sampling_step: 15, sampling_steps: 30 },
      eta_relative: 2,
      current_image: 'JPEGDATA',
    })
    expect(update).toEqual({
      step: 15,
      totalSteps: 30,
      percent: 50,
      remainingMs: 2000,
      previewImage: 'data:image/jpeg;base64,JPEGDATA',
    })
  })

  it('treats the idle endpoint as no telemetry', () => {
    expect(
      parseSdapiProgressPayload({
        progress: 0,
        state: { job: '', sampling_step: 0, sampling_steps: 0 },
        current_image: null,
      })
    ).toBeUndefined()
  })

  it('uses the weighted overall progress when step counts are absent', () => {
    const update = parseSdapiProgressPayload({ progress: 0.25, state: { job: 'sdapi', sampling_step: 0, sampling_steps: 0 } })
    expect(update?.percent).toBe(25)
  })
})

describe('job snapshot projection', () => {
  it('derives steps, percent, rate and ETA from sampling telemetry', () => {
    const update = projectJobSnapshot({
      status: 'generating',
      progress: {
        stage: 'sampling',
        detail: 'positive_prompt',
        pass: 0,
        completed: 18,
        total: 30,
        unit: 'steps',
        stageElapsedMs: 4200,
        elapsedMs: 5100,
      },
    })
    expect(update).toEqual({
      stage: 'sampling',
      detail: 'positive_prompt',
      elapsedMs: 5100,
      step: 18,
      totalSteps: 30,
      percent: 60,
      iterationsPerSecond: 18 / 4.2,
      remainingMs: (12 / (18 / 4.2)) * 1000,
    })
  })

  it('leaves unknown totals absent instead of estimating', () => {
    const update = projectJobSnapshot({
      status: 'generating',
      progress: { stage: 'conditioning', detail: 'positive_prompt', completed: null, total: null, unit: null, elapsedMs: 4100 },
    })
    expect(update).toEqual({ stage: 'conditioning', detail: 'positive_prompt', elapsedMs: 4100 })
  })

  it('reports queue position while waiting', () => {
    const update = projectJobSnapshot({ status: 'queued', queuePosition: 2 })
    expect(update).toMatchObject({ queuePosition: 2, stage: 'queued' })
  })

  it('includes preview frames only when the provider advertises them', () => {
    const snapshot = { status: 'generating', preview: { pass: 1, step: 5, totalSteps: 20, b64Json: 'PNGDATA' } }
    expect(projectJobSnapshot(snapshot).previewImage).toBeUndefined()
    expect(projectJobSnapshot(snapshot, { previewEnabled: true }).previewImage).toBe(
      'data:image/png;base64,PNGDATA'
    )
  })
})

describe('capability discovery', () => {
  it('prefers the native sdcpp surface', async () => {
    const capabilities = await discoverImageProviderCapabilities(
      'http://sd.test',
      responder({
        '/sdcpp/v1/capabilities': { status: 200, body: { current_mode: 'img_gen', features: { preview: true } } },
        '/sdapi/v1/progress': { status: 200, body: { progress: 0, state: { job: '' } } },
      })
    )
    expect(capabilities).toMatchObject({ nativeJobs: true, preview: true })
  })

  it('falls back to /sdapi/v1/progress when the native surface is absent', async () => {
    const capabilities = await discoverImageProviderCapabilities(
      'http://sd.test',
      responder({
        '/sdcpp/v1/capabilities': { status: 404 },
        '/sdapi/v1/progress': { status: 200, body: { progress: 0.3, state: { job: 'sdapi', sampling_step: 3, sampling_steps: 10 } } },
      })
    )
    expect(capabilities).toMatchObject({ nativeJobs: false, sdapiProgress: true, cancel: false })
  })

  it('returns undefined when neither surface answers', async () => {
    const capabilities = await discoverImageProviderCapabilities(
      'http://sd.test',
      responder({ '/sdcpp/v1/capabilities': { status: 404 }, '/sdapi/v1/progress': { status: 404 } })
    )
    expect(capabilities).toBeUndefined()
  })

  it('tolerates transport failures during probing', async () => {
    const capabilities = await discoverImageProviderCapabilities('http://sd.test', async () => {
      throw new Error('offline')
    })
    expect(capabilities).toBeUndefined()
  })

  it('caches discovery per origin and honors invalidation', async () => {
    invalidateImageProviderCapabilities()
    const fetchJson = vi.fn(responder({ '/sdcpp/v1/capabilities': { status: 200, body: { current_mode: 'img_gen' } } }))
    const first = await getCachedImageProviderCapabilities('http://sd.test', async () => fetchJson)
    const second = await getCachedImageProviderCapabilities('http://sd.test', async () => fetchJson)
    expect(first).toMatchObject({ nativeJobs: true })
    expect(second).toEqual(first)
    expect(fetchJson).toHaveBeenCalledTimes(1)
    invalidateImageProviderCapabilities('http://sd.test')
    await getCachedImageProviderCapabilities('http://sd.test', async () => fetchJson)
    expect(fetchJson).toHaveBeenCalledTimes(2)
    invalidateImageProviderCapabilities()
  })
})

describe('sdcpp job client', () => {
  const capabilities = {
    nativeJobs: true,
    sdapiProgress: false,
    preview: true,
    cancel: true,
    supportedModes: ['img_gen'],
    previewModes: ['none', 'proj'],
  }

  it('submits a job and returns its id', async () => {
    const submissions: Array<{ url: string; init?: Record<string, unknown> }> = []
    const client = createSdcppImageJobClient(
      'http://sd.test',
      async (url, init) => {
        submissions.push({ url, init })
        return { status: 202, body: { id: 'job_1', status: 'queued', poll_url: '/sdcpp/v1/jobs/job_1' } }
      },
      capabilities
    )
    await expect(client.submit({ prompt: 'a cat', width: 1024, height: 1024, count: 2 })).resolves.toBe('job_1')
    expect(submissions[0].url).toBe('http://sd.test/sdcpp/v1/img_gen')
    expect(JSON.parse(String(submissions[0].init?.body))).toMatchObject({
      prompt: 'a cat',
      width: 1024,
      height: 1024,
      batch_count: 2,
      preview: 'proj',
    })
  })

  it('maps submission errors to messages with codes', async () => {
    const client = createSdcppImageJobClient(
      'http://sd.test',
      responder({ '/sdcpp/v1/img_gen': { status: 429, body: { error: { code: 'queue_full', message: 'Queue is full' } } } }),
      capabilities
    )
    await expect(client.submit({ prompt: 'a cat' })).rejects.toThrow('Queue is full')
  })

  it('normalizes job polling into snapshots with data-URL images and errors', async () => {
    const client = createSdcppImageJobClient(
      'http://sd.test',
      responder({
        '/sdcpp/v1/jobs/job_1': {
          status: 200,
          body: {
            id: 'job_1',
            status: 'completed',
            queue_position: 0,
            progress: { stage: 'encoding', elapsed_ms: 9000, stage_elapsed_ms: 400, unit: 'images', completed: 1, total: 1 },
            result: { output_format: 'png', images: [{ index: 0, b64_json: 'PNGDATA' }] },
            error: null,
          },
        },
      }),
      capabilities
    )
    const snapshot = await client.poll('job_1')
    expect(snapshot.status).toBe('completed')
    expect(snapshot.images).toEqual(['data:image/png;base64,PNGDATA'])
    expect(snapshot.progress).toMatchObject({ stage: 'encoding', elapsedMs: 9000, unit: 'images' })
  })

  it('treats repeated cancellation as safe', async () => {
    const client = createSdcppImageJobClient(
      'http://sd.test',
      responder({ '/cancel': { status: 200, body: { cancel_requested: true } } }),
      capabilities
    )
    await expect(client.cancel('job_1')).resolves.toBeUndefined()
    const tolerant = createSdcppImageJobClient(
      'http://sd.test',
      responder({ '/cancel': { status: 409 } }),
      capabilities
    )
    await expect(tolerant.cancel('job_1')).resolves.toBeUndefined()
  })
})

describe('unified parameter mapping', () => {
  const capabilities = {
    nativeJobs: true,
    sdapiProgress: false,
    preview: true,
    cancel: true,
    supportedModes: ['img_gen'],
    previewModes: ['none', 'proj'],
    samplers: ['euler', 'euler_a'],
    schedulers: ['normal', 'karras'],
    loras: [{ name: 'detail', path: 'loras/detail.safetensors' }],
    outputFormats: ['png', 'jpeg', 'webp'],
  }

  function captureSubmit(): {
    client: ReturnType<typeof createSdcppImageJobClient>
    submissions: Array<{ url: string; init?: Record<string, unknown> }>
  } {
    const submissions: Array<{ url: string; init?: Record<string, unknown> }> = []
    const client = createSdcppImageJobClient(
      'http://sd.test',
      async (url, init) => {
        submissions.push({ url, init })
        return { status: 202, body: { id: 'job_1', status: 'queued' } }
      },
      capabilities
    )
    return { client, submissions }
  }

  it('maps every supported unified key onto its native request field', async () => {
    const { client, submissions } = captureSubmit()
    await client.submit({
      prompt: 'a cat',
      negativePrompt: 'blurry',
      parameters: {
        seed: 42,
        sampleSteps: 20,
        sampler: 'euler_a',
        scheduler: 'karras',
        cfgScale: 3.5,
        distilledGuidance: 2.5,
        clipSkip: 2,
        denoiseStrength: 0.6,
        outputFormat: 'jpeg',
        outputCompression: 90,
        loraName: 'detail',
        loraStrength: 0.8,
      },
    })
    expect(JSON.parse(String(submissions[0].init?.body))).toEqual({
      prompt: 'a cat',
      negative_prompt: 'blurry',
      preview: 'proj',
      seed: 42,
      sample_params: {
        sample_steps: 20,
        sample_method: 'euler_a',
        scheduler: 'karras',
        guidance: { txt_cfg: 3.5, distilled_guidance: 2.5 },
      },
      clip_skip: 2,
      strength: 0.6,
      output_format: 'jpeg',
      output_compression: 90,
      lora: [{ path: 'loras/detail.safetensors', multiplier: 0.8 }],
    })
  })

  it('drops parameters the engine schema does not define', async () => {
    const { client, submissions } = captureSubmit()
    await client.submit({
      prompt: 'a cat',
      parameters: {
        unknownKey: 1,
        sampler: 'not-advertised',
        scheduler: '(server default)',
        outputFormat: 'tiff',
        loraName: 'missing-lora',
      },
    })
    expect(JSON.parse(String(submissions[0].init?.body))).toEqual({
      prompt: 'a cat',
      preview: 'proj',
    })
  })

  it('clamps output compression into the documented range', async () => {
    const { client, submissions } = captureSubmit()
    await client.submit({ prompt: 'a cat', parameters: { outputCompression: 150 } })
    expect(JSON.parse(String(submissions[0].init?.body))).toMatchObject({ output_compression: 100 })
  })
})

describe('helpers', () => {
  it('maps aspect ratios onto native dimensions', () => {
    expect(resolveNativeJobDimensions('sd-cpp-local', '3:2')).toEqual({ width: 1536, height: 1024 })
    expect(resolveNativeJobDimensions('sd-cpp-local', 'auto')).toEqual({})
    expect(resolveNativeJobDimensions('sd-cpp-local', undefined)).toEqual({})
    expect(resolveNativeJobDimensions('sd-cpp-local', '9:21')).toEqual({})
  })

  it('appends reference image placeholders', () => {
    expect(withPromptImages('a cat', ['data:image/png;base64,A'])).toEqual({
      prompt: 'a cat <image:ref_0>',
      promptImages: { ref_0: 'data:image/png;base64,A' },
    })
    expect(withPromptImages('a cat', [])).toEqual({ prompt: 'a cat' })
  })
})

describe('sdapi progress watcher', () => {
  it('polls until stopped and stops on abort', async () => {
    const updates: number[] = []
    const controller = new AbortController()
    const stop = createSdapiProgressWatcher(
      'http://sd.test',
      async () => ({
        status: 200,
        body: { progress: 0.4, state: { job: 'sdapi', sampling_step: 4, sampling_steps: 10 } },
      }),
      {
        onProgress: (update) => updates.push(update.percent ?? -1),
        signal: controller.signal,
        intervalMs: 1,
      }
    )
    await vi.waitFor(() => expect(updates.length).toBeGreaterThanOrEqual(2))
    stop()
    const settled = updates.length
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(updates.length).toBe(settled)
  })

  it('stop is idempotent', async () => {
    const stop = createSdapiProgressWatcher(
      'http://sd.test',
      async () => ({ status: 200, body: { progress: 0.4, state: { job: 'sdapi', sampling_step: 4, sampling_steps: 10 } } }),
      { onProgress: () => {}, signal: new AbortController().signal, intervalMs: 1 }
    )
    stop()
    stop()
    stop()
  })

  it('stops after a bounded run of consecutive transport errors', async () => {
    let calls = 0
    const stop = createSdapiProgressWatcher(
      'http://sd.test',
      async () => {
        calls += 1
        throw new Error('offline')
      },
      { onProgress: () => {}, signal: new AbortController().signal, intervalMs: 1 }
    )
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS))
    const settled = calls
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(settled)
    expect(calls).toBeLessThanOrEqual(SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS + 1)
    stop()
  })

  it('counts non-200 answers toward the consecutive-error cutoff', async () => {
    let calls = 0
    createSdapiProgressWatcher(
      'http://sd.test',
      async () => {
        calls += 1
        return { status: 500 }
      },
      { onProgress: () => {}, signal: new AbortController().signal, intervalMs: 1 }
    )
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS))
    const settled = calls
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(settled)
  })

  it('resets the error counter after a successful poll', async () => {
    let calls = 0
    const stop = createSdapiProgressWatcher(
      'http://sd.test',
      async () => {
        calls += 1
        // Five failures then a success: the success must reset the counter so
        // polling survives past the consecutive-error cutoff.
        if (calls === 5) {
          return { status: 200, body: { progress: 0.2, state: { job: 'sdapi', sampling_step: 2, sampling_steps: 10 } } }
        }
        throw new Error('offline')
      },
      { onProgress: () => {}, signal: new AbortController().signal, intervalMs: 1 }
    )
    // Reaching call 6 proves the cutoff did not trip after the reset.
    await vi.waitFor(() => expect(calls).toBeGreaterThan(SDAPI_PROGRESS_MAX_CONSECUTIVE_ERRORS))
    stop()
    const settled = calls
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(settled)
  })
})