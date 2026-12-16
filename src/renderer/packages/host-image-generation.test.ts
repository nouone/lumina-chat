import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHostAwareImageModel, MainHostImageModel } from './host-image-generation'

interface StubDesktopWindow {
  electronAPI?: {
    mainInferenceScheduling?: boolean
    invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>
    onImagePaintProgress?: (callback: (event: { operationId: string; image: string }) => void) => () => void
  }
}

function stubDesktopWindow(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  onImagePaintProgress?: NonNullable<StubDesktopWindow['electronAPI']>['onImagePaintProgress'],
  enabled = true
) {
  vi.stubGlobal('window', {
    electronAPI: {
      mainInferenceScheduling: enabled,
      invoke,
      ...(onImagePaintProgress ? { onImagePaintProgress } : {}),
    },
  } as StubDesktopWindow)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('host-aware image generation', () => {
  it('falls back to the renderer model factory when main-host mediation is off', async () => {
    const rendererModel = { paint: vi.fn() }
    const model = await createHostAwareImageModel(
      { provider: 'openai', modelId: 'gpt-image-1' },
      async () => rendererModel
    )
    expect(model).toBe(rendererModel)
  })

  it('routes the paint through the named main operation with portable payloads and progress', async () => {
    const listeners: ((event: { operationId: string; image: string }) => void)[] = []
    const invoke = vi.fn(async (_channel: string, command: unknown) => {
      const { operationId } = command as { operationId: string }
      listeners.forEach((listener) => listener({ operationId, image: 'data:image/png;base64,PROGRESS' }))
      return { id: operationId, images: ['data:image/png;base64,FINAL'] }
    })
    stubDesktopWindow(invoke, (callback) => {
      listeners.push(callback)
      return () => {}
    })
    const model = await createHostAwareImageModel({ provider: 'openai', modelId: 'gpt-image-1' }, async () => ({
      paint: vi.fn(),
    }))
    expect(model).toBeInstanceOf(MainHostImageModel)
    const callback = vi.fn()
    const images = await model.paint(
      { prompt: 'a blue bird', images: [{ imageUrl: 'data:image/png;base64,REF' }], num: 1, aspectRatio: '1:1' },
      new AbortController().signal,
      callback
    )
    expect(images).toEqual(['data:image/png;base64,FINAL'])
    expect(callback).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,PROGRESS')
    expect(invoke).toHaveBeenCalledWith(BASIC_CHAT_RUNS.imagePaint, {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      selection: { provider: 'openai', modelId: 'gpt-image-1' },
      prompt: 'a blue bird',
      referenceImages: ['data:image/png;base64,REF'],
      num: 1,
      aspectRatio: '1:1',
    })
  })

  it('cancels the main operation when the caller aborts', async () => {
    const invokes: { channel: string; payload: unknown }[] = []
    const resolvers: ((value: unknown) => void)[] = []
    const invoke = vi.fn((channel: string, payload: unknown) => {
      invokes.push({ channel, payload })
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    })
    stubDesktopWindow(invoke)
    const controller = new AbortController()
    const model = await createHostAwareImageModel({ provider: 'openai', modelId: 'gpt-image-1' }, async () => ({
      paint: vi.fn(),
    }))
    const pending = model.paint({ prompt: 'a blue bird', num: 1 }, controller.signal)
    await vi.waitFor(() => expect(invokes).toHaveLength(1))
    controller.abort()
    await vi.waitFor(() => expect(invokes).toHaveLength(2))
    expect(invokes[1]).toMatchObject({ channel: BASIC_CHAT_RUNS.cancel })
    expect(invokes[1].payload).toBe((invokes[0].payload as { operationId: string }).operationId)
    resolvers[0]({ id: 'op-1', images: ['data:image/png;base64,FINAL'] })
    await expect(pending).resolves.toEqual(['data:image/png;base64,FINAL'])
  })
})
