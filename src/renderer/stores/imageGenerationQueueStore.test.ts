import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  start: vi.fn(),
  currentGeneratingId: null as string | null,
}))

vi.mock('./imageGenerationActions', () => ({
  getImageGenerationService: () => ({ subscribe: mocks.subscribe }),
  startImageGeneration: mocks.start,
}))
vi.mock('./imageGenerationStore', () => ({
  imageGenerationStore: { getState: () => ({ currentGeneratingId: mocks.currentGeneratingId }) },
}))
vi.mock('@/packages/chatbox-cli/image-queue', () => ({
  startQueuedImageGeneration: (start: () => Promise<unknown>) => start(),
}))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ error: vi.fn() }) }))

import type { GenerateImageParams } from '@chatbox/core/application/image-generation'
import { imageGenerationQueueStore } from './imageGenerationQueueStore'

const params: GenerateImageParams = {
  prompt: 'a bird',
  referenceImages: [],
  model: { provider: 'chatbox-ai', modelId: 'gpt-image-1' },
}

// The driver subscribes to the service once per module; the closure stays valid
// across tests because pump() reads fresh store state on every call.
function drainTrigger(): () => void {
  return mocks.subscribe.mock.calls[0]?.[0] as () => void
}

describe('imageGenerationQueueStore', () => {
  beforeEach(() => {
    imageGenerationQueueStore.setState({ jobs: [] })
    mocks.start.mockReset()
    mocks.currentGeneratingId = null
  })

  it('starts a queued job as soon as the service is idle', async () => {
    mocks.start.mockResolvedValue({ recordId: 'new-record' })
    imageGenerationQueueStore.getState().enqueue(params)
    await vi.waitFor(() => {
      expect(imageGenerationQueueStore.getState().jobs).toHaveLength(0)
    })
    expect(mocks.start).toHaveBeenCalledWith(params)
  })

  it('holds jobs while the service is busy and drains them when it goes idle', async () => {
    mocks.currentGeneratingId = 'current-record'
    imageGenerationQueueStore.getState().enqueue(params)
    expect(mocks.start).not.toHaveBeenCalled()
    expect(imageGenerationQueueStore.getState().jobs).toHaveLength(1)

    mocks.currentGeneratingId = null
    mocks.start.mockResolvedValue({ recordId: 'queued-record' })
    drainTrigger()()
    await vi.waitFor(() => {
      expect(imageGenerationQueueStore.getState().jobs).toHaveLength(0)
    })
    expect(mocks.start).toHaveBeenCalledTimes(1)
  })

  it('keeps jobs queued in submission order', async () => {
    mocks.currentGeneratingId = 'current-record'
    const store = imageGenerationQueueStore.getState()
    store.enqueue({ ...params, prompt: 'first' })
    store.enqueue({ ...params, prompt: 'second' })
    expect(imageGenerationQueueStore.getState().jobs.map((job) => job.prompt)).toEqual(['first', 'second'])

    mocks.currentGeneratingId = null
    mocks.start.mockResolvedValue({ recordId: 'queued-record' })
    drainTrigger()()
    // With the service idle, the driver drains the queue head-to-tail.
    await vi.waitFor(() => {
      expect(imageGenerationQueueStore.getState().jobs).toHaveLength(0)
    })
    expect(mocks.start.mock.calls.map((call) => (call[0] as GenerateImageParams).prompt)).toEqual([
      'first',
      'second',
    ])
  })

  it('remove and clear drop jobs without starting them', () => {
    mocks.currentGeneratingId = 'current-record'
    const store = imageGenerationQueueStore.getState()
    const id = store.enqueue(params)
    store.enqueue({ ...params, prompt: 'second' })
    store.remove(id)
    expect(imageGenerationQueueStore.getState().jobs.map((job) => job.prompt)).toEqual(['second'])
    store.clear()
    expect(imageGenerationQueueStore.getState().jobs).toHaveLength(0)
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it('drops a failed start and keeps the queue moving', async () => {
    mocks.currentGeneratingId = 'current-record'
    const store = imageGenerationQueueStore.getState()
    store.enqueue({ ...params, prompt: 'first' })
    store.enqueue({ ...params, prompt: 'second' })

    mocks.currentGeneratingId = null
    mocks.start.mockRejectedValueOnce(new Error('model unavailable')).mockResolvedValue({ recordId: 'queued-record' })
    drainTrigger()()
    await vi.waitFor(() => {
      expect(mocks.start).toHaveBeenCalledTimes(2)
    })
    await vi.waitFor(() => {
      expect(imageGenerationQueueStore.getState().jobs).toHaveLength(0)
    })
  })
})