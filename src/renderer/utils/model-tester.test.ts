import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { Config, Settings } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getModel: vi.fn(),
  chat: vi.fn(),
  platform: {} as Record<string, unknown>,
  flushPersistence: vi.fn(),
}))
vi.mock('@shared/models', () => ({ getModel: mocks.getModel }))
vi.mock('@/platform', () => ({ default: mocks.platform }))
vi.mock('@/stores/settingsStore', () => ({ settingsService: { flushPersistence: mocks.flushPersistence } }))

import { type ModelTestState, pingModel, testModelCapabilities } from './model-tester'

const options = {
  providerId: 'local-embedding',
  modelId: 'text-embeddings-inference',
  settings: {} as Settings,
  configs: {} as Config,
  dependencies: {} as ModelDependencies,
}
beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.platform)) delete mocks.platform[key]
})

it('tests embeddings against /v1/embeddings using the existing provider adapter, without chat probes', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        data: [{ object: 'embedding', embedding: [0.1, 0.2, 0.3], index: 0 }],
        model: 'text-embeddings-inference',
        usage: { prompt_tokens: 4, total_tokens: 4 },
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  )
  const provider = createOpenAICompatible({
    name: 'local',
    baseURL: 'http://127.0.0.1:8086/v1',
    apiKey: 'local',
    fetch,
  })
  mocks.getModel.mockReturnValue({
    chat: mocks.chat,
    getTextEmbeddingModel: () => provider.embeddingModel(options.modelId),
  })
  const state = await testModelCapabilities({ ...options, modelType: 'embedding' })
  expect(state).toEqual({ testing: false, basicTest: { status: 'success' } })
  expect(fetch).toHaveBeenCalledOnce()
  expect(String(fetch.mock.calls[0][0])).toBe('http://127.0.0.1:8086/v1/embeddings')
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
    model: 'text-embeddings-inference',
    input: ['Embedding connection test.'],
  })
  expect(mocks.chat).not.toHaveBeenCalled()
})

it('reports a real embedding provider failure instead of falling back to a chat request', async () => {
  mocks.getModel.mockReturnValue({
    chat: mocks.chat,
    getTextEmbeddingModel: () => {
      throw new Error('Embedding service unavailable')
    },
  })
  const state = await testModelCapabilities({ ...options, modelType: 'embedding' })
  expect(state.basicTest).toEqual({ status: 'error', error: 'Error: Embedding service unavailable' })
  expect(state.testing).toBe(false)
  expect(mocks.chat).not.toHaveBeenCalled()
})

it('preserves the existing chat, vision and tool tests for chat models', async () => {
  mocks.chat.mockResolvedValue({})
  mocks.getModel.mockReturnValue({ chat: mocks.chat })
  const state = await testModelCapabilities(options)
  expect(mocks.chat).toHaveBeenCalledTimes(3)
  expect(state.basicTest?.status).toBe('success')
  expect(state.visionTest?.status).toBe('success')
  expect(state.toolTest?.status).toBe('success')
})

it('emits the capability progress shape through onStateChange', async () => {
  mocks.chat.mockResolvedValue({})
  mocks.getModel.mockReturnValue({ chat: mocks.chat })
  const states: ModelTestState[] = []
  await testModelCapabilities({ ...options, onStateChange: (state) => states.push({ ...state }) })
  expect(
    states.map((state) => [state.testing, state.basicTest?.status, state.visionTest?.status, state.toolTest?.status])
  ).toEqual([
    [true, 'pending', 'pending', 'pending'],
    [true, 'success', 'pending', 'pending'],
    [true, 'success', 'success', 'pending'],
    [true, 'success', 'success', 'success'],
    [false, 'success', 'success', 'success'],
  ])
})

it('keeps the single-chat ping fixture and its signal on the local path', async () => {
  mocks.chat.mockResolvedValue({})
  mocks.getModel.mockReturnValue({ chat: mocks.chat })
  const controller = new AbortController()
  const result = await pingModel({ ...options, providerId: 'openai', modelId: 'gpt-test', signal: controller.signal })
  expect(mocks.chat).toHaveBeenCalledOnce()
  expect(mocks.chat.mock.calls[0][0]).toEqual([{ role: 'user', content: 'Hi' }])
  expect(mocks.chat.mock.calls[0][1]).toMatchObject({ onResultChange: undefined, signal: controller.signal })
  expect(result).toEqual({ ok: true })
})

it('keeps the image probe fixture with the local ComfyUI quick check', async () => {
  const paint = vi.fn().mockResolvedValue(['data:image/png;base64,fixture'])
  mocks.getModel.mockReturnValue({ chat: mocks.chat, paint })
  const state = await testModelCapabilities({
    ...options,
    providerId: 'openai',
    modelId: 'image-test',
    modelType: 'image',
    settings: { providers: { openai: { useProxy: true, apiHost: 'http://localhost:8188' } } } as unknown as Settings,
    dependencies: { platformType: 'desktop' } as ModelDependencies,
  })
  expect(state).toEqual({ testing: false, basicTest: { status: 'success' } })
  expect(paint).toHaveBeenCalledWith(
    { prompt: 'A simple blue square on a white background.', num: 1, quickCheck: true },
    expect.any(AbortSignal)
  )
})

it('applies the agreed probe deadlines as abort signals', async () => {
  const paint = vi.fn().mockResolvedValue(['data:image/png;base64,fixture'])
  mocks.getModel.mockReturnValue({ chat: mocks.chat, paint })
  await testModelCapabilities({
    ...options,
    providerId: 'openai',
    modelId: 'image-test',
    modelType: 'image',
    settings: { providers: { openai: { useProxy: true, apiHost: 'http://127.0.0.1:8188' } } } as unknown as Settings,
    dependencies: { platformType: 'desktop' } as ModelDependencies,
  })
  const [params, signal] = paint.mock.calls[0]
  expect(params).toEqual({ prompt: 'A simple blue square on a white background.', num: 1, quickCheck: true })
  // The image probe carries its agreed 120s deadline as an abort signal; the
  // embedding probe carries the same shape via its embed call (main-side test).
  expect(signal).toBeInstanceOf(AbortSignal)
  expect((signal as AbortSignal).aborted).toBe(false)
})

it('mediates capability tests through the desktop operation with an identity-only payload', async () => {
  const testModelConnection = vi.fn().mockResolvedValue({
    ok: true,
    state: { testing: false, basicTest: { status: 'success' } },
  })
  mocks.platform.testModelConnection = testModelConnection
  const onStateChange = vi.fn()
  const state = await testModelCapabilities({
    ...options,
    providerId: 'openai',
    modelId: 'gpt-test',
    modelType: 'chat',
    onStateChange,
  })
  expect(mocks.flushPersistence).toHaveBeenCalledOnce()
  expect(testModelConnection).toHaveBeenCalledWith(
    { providerId: 'openai', modelId: 'gpt-test', modelType: 'chat', mode: 'capabilities' },
    { onStateChange }
  )
  const [request] = testModelConnection.mock.calls[0]
  expect(Object.keys(request).sort()).toEqual(['mode', 'modelId', 'modelType', 'providerId'])
  expect(state).toEqual({ testing: false, basicTest: { status: 'success' } })
})

it('maps desktop operation failures into the existing error state', async () => {
  mocks.platform.testModelConnection = vi.fn().mockResolvedValue({ ok: false, error: 'credentials-unavailable' })
  const state = await testModelCapabilities({ ...options, providerId: 'openai', modelId: 'gpt-test' })
  expect(state).toEqual({ testing: false, basicTest: { status: 'error', error: 'credentials-unavailable' } })
})

it('mediates pings with the cancellation signal and maps outcomes', async () => {
  const controller = new AbortController()
  mocks.platform.testModelConnection = vi.fn().mockResolvedValue({
    ok: true,
    state: { testing: false, basicTest: { status: 'success' } },
  })
  const result = await pingModel({
    ...options,
    providerId: 'openai',
    modelId: 'gpt-test',
    vision: true,
    signal: controller.signal,
  })
  expect(mocks.flushPersistence).toHaveBeenCalledOnce()
  expect(mocks.platform.testModelConnection).toHaveBeenCalledWith(
    { providerId: 'openai', modelId: 'gpt-test', mode: 'ping', vision: true },
    { signal: controller.signal }
  )
  expect(result).toEqual({ ok: true })

  mocks.platform.testModelConnection = vi.fn().mockResolvedValue({ ok: false, error: 'connection-test-failed' })
  await expect(pingModel({ ...options, providerId: 'openai', modelId: 'gpt-test' })).resolves.toEqual({
    ok: false,
    error: 'connection-test-failed',
  })

  mocks.platform.testModelConnection = vi.fn().mockResolvedValue({
    ok: true,
    state: { testing: false, basicTest: { status: 'error', error: 'upstream said no' } },
  })
  await expect(pingModel({ ...options, providerId: 'openai', modelId: 'gpt-test' })).resolves.toEqual({
    ok: false,
    error: 'upstream said no',
  })
})
