import { describe, expect, it, vi } from 'vitest'
import type { BlobStoragePort, ImageGenerationStoragePort } from '../../ports'
import type { ImageGeneration } from '../../types'
import { ImageGenerationService } from './ImageGenerationService'
import type { ImageGenerationJobClient, ImageGenerationServiceOptions } from './index'
import type { GenerateImageParams, ImageGenerationProgressEvent } from './types'
import type { ImageProgressSupport, ImageProviderCapabilities } from './progress'

const params: GenerateImageParams = {
  prompt: 'a blue bird',
  referenceImages: [],
  model: { provider: 'local-sd', modelId: 'sd-cpp-local' },
}

const nativeCapabilities: ImageProviderCapabilities = {
  nativeJobs: true,
  sdapiProgress: false,
  preview: true,
  cancel: true,
  supportedModes: ['img_gen'],
  previewModes: ['none', 'proj'],
}

function fixture(overrides: Partial<ImageGenerationServiceOptions> = {}) {
  const records = new Map<string, ImageGeneration>()
  const blobs = new Map<string, string>()
  let nextId = 0
  const storage = {
    initialize: vi.fn(async () => {}),
    create: vi.fn(async (record: ImageGeneration) => {
      records.set(record.id, structuredClone(record))
    }),
    update: vi.fn(async (id: string, updates: Partial<ImageGeneration>) => {
      const previous = records.get(id)
      if (!previous) return null
      const record = { ...previous, ...structuredClone(updates) }
      records.set(id, record)
      return record
    }),
    getById: vi.fn(async (id: string) => records.get(id) ?? null),
    delete: vi.fn(async (id: string) => {
      records.delete(id)
    }),
    getPage: vi.fn(async (cursor: number, limit = 20) => {
      const items = [...records.values()].sort((a, b) => b.createdAt - a.createdAt)
      return { items: items.slice(cursor, cursor + limit), total: items.length, nextCursor: null }
    }),
    getTotal: vi.fn(async () => records.size),
  } satisfies ImageGenerationStoragePort
  const blobStorage = {
    get: vi.fn(async (key: string) => blobs.get(key) ?? null),
    set: vi.fn(async (key: string, data: string) => {
      blobs.set(key, data)
    }),
    remove: vi.fn(async (key: string) => {
      blobs.delete(key)
    }),
    keys: vi.fn(async () => [...blobs.keys()]),
  } satisfies BlobStoragePort
  const paint = vi
    .fn<Awaited<ReturnType<ImageGenerationServiceOptions['createModel']>>['paint']>()
    .mockResolvedValue(['data:image/png;base64,AAAA'])
  const service = new ImageGenerationService({
    storage,
    blobStorage,
    asyncClient: { submit: vi.fn(), poll: vi.fn() },
    createModel: async () => ({ paint }),
    resolveReferenceImage: blobStorage.get,
    createId: () => `record-${++nextId}`,
    createImageKey: (id) => `picture:image-gen:${id}:${++nextId}`,
    pollIntervalMs: 0,
    progressPollIntervalMs: 0,
    ...overrides,
  })
  const progressEvents: ImageGenerationProgressEvent[] = []
  service.subscribeProgress((event) => progressEvents.push(event))
  return { service, storage, blobStorage, records, blobs, paint, progressEvents }
}

function jobClient(overrides: Partial<ImageGenerationJobClient> = {}): ImageGenerationJobClient {
  return {
    capabilities: nativeCapabilities,
    submit: vi.fn(async () => 'job-1'),
    poll: vi.fn(async () => ({ status: 'generating' })),
    cancel: vi.fn(async () => {}),
    ...overrides,
  }
}

function imageProgressSupport(overrides: Partial<ImageProgressSupport> = {}): ImageProgressSupport {
  return {
    detect: vi.fn(async () => nativeCapabilities),
    jobClient: vi.fn(async () => jobClient()),
    startSdapiProgressPolling: vi.fn(),
    ...overrides,
  }
}

describe('native image job monitoring', () => {
  it('tracks a job to completion, persists images and emits progress', async () => {
    const client = jobClient({
      poll: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'generating',
          queuePosition: 0,
          progress: {
            stage: 'sampling',
            pass: 0,
            completed: 18,
            total: 30,
            unit: 'steps',
            stageElapsedMs: 4200,
            elapsedMs: 5100,
          },
          preview: { pass: 1, step: 18, totalSteps: 30, b64Json: 'PREVIEW' },
        })
        .mockResolvedValueOnce({
          status: 'completed',
          progress: { stage: 'encoding', elapsedMs: 9000, unit: 'images', completed: 1, total: 1 },
          images: ['data:image/png;base64,IMAGE'],
        }),
    })
    const imageProgress = imageProgressSupport({ jobClient: vi.fn(async () => client) })
    const f = fixture({ imageProgress })

    const handle = await f.service.start(params)
    await expect(handle.completion).resolves.not.toBeNull()

    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('done')
    expect(record?.generatedImages).toHaveLength(1)
    expect([...f.blobs.values()]).toContain('data:image/png;base64,IMAGE')
    expect(client.submit).toHaveBeenCalledTimes(1)
    expect(client.cancel).not.toHaveBeenCalled()
    expect(f.progressEvents.length).toBeGreaterThanOrEqual(2)
    expect(f.progressEvents[0]).toMatchObject({
      recordId: handle.recordId,
      update: {
        stage: 'sampling',
        step: 18,
        totalSteps: 30,
        percent: 60,
        elapsedMs: 5100,
        previewImage: 'data:image/png;base64,PREVIEW',
      },
    })
    expect(f.progressEvents[1].update).toMatchObject({ stage: 'encoding', elapsedMs: 9000 })
  })

  it('cancels the provider job when the user stops an advertised-cancel engine', async () => {
    const client = jobClient({
      poll: vi.fn(async () => ({
        status: 'generating',
        progress: { stage: 'sampling', completed: 2, total: 30, unit: 'steps', stageElapsedMs: 500, elapsedMs: 600 },
      })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start(params)
    await vi.waitFor(() => expect(client.poll).toHaveBeenCalled())
    f.service.cancel()
    await handle.completion

    expect(client.cancel).toHaveBeenCalledWith('job-1')
    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('error')
    expect(record?.error).toBe('Image generation was cancelled.')
  })

  it('records provider failure details', async () => {
    const client = jobClient({
      poll: vi.fn(async () => ({
        status: 'failed',
        error: { code: 'generation_failed', message: 'generate_image returned empty results' },
      })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start(params)
    await handle.completion

    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('error')
    expect(record?.error).toBe('generate_image returned empty results')
    expect(record?.errorCode).toBe('generation_failed')
  })

  it('does not request provider cancellation when the engine does not advertise it', async () => {
    const client = jobClient({
      capabilities: { ...nativeCapabilities, cancel: false },
      poll: vi.fn(async () => ({
        status: 'generating',
        progress: { stage: 'sampling', completed: 1, total: 30, unit: 'steps', stageElapsedMs: 400, elapsedMs: 500 },
      })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start(params)
    await vi.waitFor(() => expect(client.poll).toHaveBeenCalled())
    f.service.cancel()
    await handle.completion

    expect(client.cancel).not.toHaveBeenCalled()
    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('error')
    expect(record?.error).toBe('Image generation was cancelled.')
  })

  it('passes reference images through native prompt placeholders', async () => {
    const client = jobClient({
      poll: vi.fn(async () => ({
        status: 'completed',
        images: ['data:image/png;base64,IMAGE'],
      })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start({ ...params, referenceImages: ['data:image/png;base64,REF'] })
    await handle.completion

    expect(client.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'a blue bird <image:ref_0>',
        promptImages: { ref_0: 'data:image/png;base64,REF' },
      }),
      expect.anything()
    )
  })

  it('falls back to the synchronous paint path when capabilities are undiscoverable', async () => {
    const imageProgress = imageProgressSupport({
      detect: vi.fn(async () => undefined),
      jobClient: vi.fn(async () => jobClient()),
    })
    const f = fixture({ imageProgress })

    const handle = await f.service.start(params)
    await handle.completion

    expect(f.paint).toHaveBeenCalledTimes(1)
    expect(imageProgress.jobClient).not.toHaveBeenCalled()
    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('done')
  })

  it('polls the sdapi compatibility endpoint during synchronous generation', async () => {
    let captured: ((update: { percent?: number }) => void) | undefined
    const stop = vi.fn()
    const imageProgress = imageProgressSupport({
      detect: vi.fn(async () => ({
        nativeJobs: false,
        sdapiProgress: true,
        preview: false,
        cancel: false,
        supportedModes: [],
        previewModes: [],
      })),
      jobClient: vi.fn(async () => jobClient()),
      startSdapiProgressPolling: vi.fn((_model, context) => {
        captured = context.onProgress
        return stop
      }),
    })
    const f = fixture({
      imageProgress,
      createModel: async () => ({
        paint: vi.fn(async (_request: unknown, _signal: unknown, callback?: (data: string) => void) => {
          captured?.({ percent: 42 })
          await callback?.('data:image/png;base64,AAAA')
          return ['data:image/png;base64,AAAA']
        }),
      }),
    })

    const handle = await f.service.start(params)
    await handle.completion

    expect(imageProgress.startSdapiProgressPolling).toHaveBeenCalledTimes(1)
    expect(imageProgress.jobClient).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(f.progressEvents).toHaveLength(1)
    expect(f.progressEvents[0]).toMatchObject({ recordId: handle.recordId, update: { percent: 42 } })
    const record = await f.service.getRecord(handle.recordId)
    expect(record?.status).toBe('done')
  })

  it('keeps concurrent jobs independent across sequential generations', async () => {
    const firstClient = jobClient({
      poll: vi.fn(async () => ({
        status: 'completed',
        images: ['data:image/png;base64,ONE'],
      })),
    })
    const secondClient = jobClient({
      poll: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'queued',
          queuePosition: 1,
          progress: { stage: 'waiting', elapsedMs: 0 },
        })
        .mockResolvedValueOnce({
          status: 'completed',
          images: ['data:image/png;base64,TWO'],
        }),
    })
    let call = 0
    const imageProgress = imageProgressSupport({
      jobClient: vi.fn(async () => (call++ === 0 ? firstClient : secondClient)),
    })
    const f = fixture({ imageProgress })

    const first = await f.service.start(params)
    await first.completion
    const second = await f.service.start(params)
    await second.completion

    expect(firstClient.submit).toHaveBeenCalledTimes(1)
    expect(secondClient.submit).toHaveBeenCalledTimes(1)
    const firstRecord = await f.service.getRecord(first.recordId)
    const secondRecord = await f.service.getRecord(second.recordId)
    expect(firstRecord?.status).toBe('done')
    expect(secondRecord?.status).toBe('done')
    expect([...f.blobs.values()].sort()).toEqual(['data:image/png;base64,ONE', 'data:image/png;base64,TWO'])
    const queued = f.progressEvents.find((event) => event.recordId === second.recordId && event.update.queuePosition !== undefined)
    expect(queued?.update.stage).toBe('waiting')
  })
})

describe('unified parameters reach the provider', () => {
  it('carries the negative prompt and validated parameters into the native job request', async () => {
    const client = jobClient({
      poll: vi.fn(async () => ({ status: 'completed', images: ['data:image/png;base64,IMAGE'] })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start({
      ...params,
      negativePrompt: '  blurry  ',
      parameters: { seed: 42, sampleSteps: 20, cfgScale: 3.5, sampler: 'euler' },
    })
    await handle.completion

    expect(client.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        negativePrompt: 'blurry',
        parameters: { seed: 42, sampleSteps: 20, cfgScale: 3.5, sampler: 'euler' },
      }),
      expect.anything()
    )
    const record = await f.service.getRecord(handle.recordId)
    expect(record?.negativePrompt).toBe('blurry')
    expect(record?.parameters).toEqual({ seed: 42, sampleSteps: 20, cfgScale: 3.5, sampler: 'euler' })
  })

  it('prefers explicit width/height parameters over the aspect ratio mapping', async () => {
    const client = jobClient({
      poll: vi.fn(async () => ({ status: 'completed', images: ['data:image/png;base64,IMAGE'] })),
    })
    const f = fixture({ imageProgress: imageProgressSupport({ jobClient: vi.fn(async () => client) }) })

    const handle = await f.service.start({
      ...params,
      aspectRatio: '3:2',
      parameters: { width: 768, height: 768 },
    })
    await handle.completion

    expect(client.submit).toHaveBeenCalledWith(
      expect.objectContaining({ width: 768, height: 768 }),
      expect.anything()
    )
  })

  it('resends the same effective parameters on retry', async () => {
    const firstClient = jobClient({
      poll: vi.fn(async () => ({ status: 'completed', images: ['data:image/png;base64,IMAGE'] })),
    })
    const retryClient = jobClient({
      poll: vi.fn(async () => ({ status: 'completed', images: ['data:image/png;base64,IMAGE2'] })),
    })
    let call = 0
    const f = fixture({
      imageProgress: imageProgressSupport({
        jobClient: vi.fn(async () => (call++ === 0 ? firstClient : retryClient)),
      }),
    })

    const handle = await f.service.start({
      ...params,
      parameters: { seed: 7, sampleSteps: 12 },
    })
    await handle.completion

    const retryHandle = await f.service.retry(handle.recordId)
    await retryHandle.completion

    expect(retryClient.submit).toHaveBeenCalledWith(
      expect.objectContaining({ parameters: { seed: 7, sampleSteps: 12 } }),
      expect.anything()
    )
  })
})