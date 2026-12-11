import {
  invalidateImageProviderCapabilities,
  type ImageGenerationModel,
  type ImageProviderJsonFetch,
} from '@chatbox/core/application/image-generation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  settings: {
    customProviders: [{ id: 'sd-local', name: 'SD Local' }],
    providers: { 'sd-local': { apiHost: 'http://127.0.0.1:8188/v1' } },
  } as Record<string, unknown>,
}))

vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: () => mocks.settings },
}))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ error: vi.fn() }) }))
vi.mock('@/adapters', () => ({ createModelDependencies: vi.fn() }))

import { imageProgressSupport, setImageProviderTransportFactory } from './image-progress'

const model: ImageGenerationModel = { provider: 'sd-local', modelId: 'sd-cpp-local' }

let requests: string[] = []

function countingTransport(): ImageProviderJsonFetch {
  return async (url) => {
    requests.push(url)
    // No native surface: discovery must fall back to the sdapi progress endpoint.
    if (url.endsWith('/sdcpp/v1/capabilities')) return { status: 404 }
    return { status: 200, body: sdapiBody }
  }
}

const sdapiBody = {
  progress: 0.5,
  state: { job: 'sdapi', sampling_step: 5, sampling_steps: 10 },
  current_image: null,
}

beforeEach(() => {
  requests = []
  invalidateImageProviderCapabilities()
})

afterEach(() => {
  setImageProviderTransportFactory(undefined)
})

describe('image progress bridge stop-handle wiring', () => {
  it('terminates real watcher polling on stop: no further HTTP requests', async () => {
    setImageProviderTransportFactory(async () => countingTransport())
    const updates: number[] = []
    const stop = imageProgressSupport.startSdapiProgressPolling!(model, {
      onProgress: (update) => updates.push(update.percent ?? -1),
      signal: new AbortController().signal,
    })!
    expect(stop).toBeTypeOf('function')
    await vi.waitFor(() => expect(updates.length).toBeGreaterThanOrEqual(1))
    stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const settledRequests = requests.length
    const settledUpdates = updates.length
    // The real watcher handle must be invoked: nothing new is requested or emitted.
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(requests.length).toBe(settledRequests)
    expect(updates.length).toBe(settledUpdates)
    expect(requests.some((url) => url.includes('/sdapi/v1/progress'))).toBe(true)
  })

  it('stop is idempotent and safe to call twice', async () => {
    setImageProviderTransportFactory(async () => countingTransport())
    const stop = imageProgressSupport.startSdapiProgressPolling!(model, {
      onProgress: () => {},
      signal: new AbortController().signal,
    })!
    await vi.waitFor(() => expect(requests.some((url) => url.includes('/sdapi/v1/progress'))).toBe(true))
    stop()
    expect(() => stop()).not.toThrow()
    const settled = requests.length
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(requests.length).toBe(settled)
  })

  it('stopping before the watcher exists prevents any progress polling', async () => {
    // Delay the capabilities probe so stop() lands before the watcher is created.
    let releaseProbe: (() => void) | undefined
    setImageProviderTransportFactory(async () => async (url) => {
      requests.push(url)
      if (url.endsWith('/sdcpp/v1/capabilities')) {
        await new Promise<void>((resolve) => {
          releaseProbe = resolve
        })
        return { status: 404 }
      }
      return { status: 200, body: sdapiBody }
    })
    const stop = imageProgressSupport.startSdapiProgressPolling!(model, {
      onProgress: () => {},
      signal: new AbortController().signal,
    })!
    stop()
    releaseProbe?.()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requests.some((url) => url.endsWith('/sdcpp/v1/capabilities'))).toBe(true)
    expect(requests.some((url) => url.includes('/sdapi/v1/progress'))).toBe(false)
  })

  it('built-in providers without a custom origin never poll', async () => {
    setImageProviderTransportFactory(async () => countingTransport())
    const stop = imageProgressSupport.startSdapiProgressPolling!(
      { provider: 'chatbox-ai', modelId: 'gpt-image-1' },
      { onProgress: () => {}, signal: new AbortController().signal }
    )
    expect(stop).toBeUndefined()
    expect(requests).toHaveLength(0)
  })
})