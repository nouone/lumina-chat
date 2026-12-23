import { type EmbeddingModel, embed, jsonSchema, type ModelMessage, type ToolSet } from 'ai'
import { getModel } from './models'
import type { CallChatCompletionOptions, ModelInterface } from './models/types'
import type { ModelConnectionTestState } from './provider-connection'
import type { Config, ProviderModelInfo, Settings } from './types'
import type { ModelDependencies } from './types/adapters'

export const TEST_IMAGE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='

const testWeatherTools: CallChatCompletionOptions['tools'] = {
  get_weather: {
    description: 'Get the weather',
    inputSchema: jsonSchema({
      type: 'object',
      properties: {
        location: { type: 'string', description: 'City name' },
      },
      required: ['location'],
      additionalProperties: false,
    }),
    execute: async () => ({ temperature: 72, condition: 'sunny' }),
  },
} satisfies ToolSet

export type ConnectionProbeOptions = {
  settings: Settings
  providerId: string
  modelId: string
  configs: Config
  dependencies: ModelDependencies
  modelType?: ProviderModelInfo['type']
  /** 'capabilities' runs the full probe sequence; 'ping' is a single chat probe. */
  mode?: 'capabilities' | 'ping'
  /** Ping mode only: adds the fixed vision fixture to the single chat probe. */
  vision?: boolean
  onStateChange?: (state: ModelConnectionTestState) => void
  signal?: AbortSignal
}

/**
 * Each capability probe gets its own deadline: a model that never answers one probe
 * (a reasoning model thinking at length, or a server that stalls on an image) marks
 * that probe failed instead of leaving Test Model spinning forever.
 */
export const CAPABILITY_PROBE_TIMEOUT_MS = 60_000

function probeSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(CAPABILITY_PROBE_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

function probeError(e: unknown): string {
  const error = e as { responseBody?: string; message?: string; name?: string }
  if (error?.name === 'TimeoutError') return `No answer within ${CAPABILITY_PROBE_TIMEOUT_MS / 1000} s.`
  return error?.responseBody || error?.message || String(e)
}

function visionProbeMessages(): ModelMessage[] {
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What color is in this image?' },
        { type: 'image', image: `data:image/png;base64,${TEST_IMAGE_BASE64}` },
      ],
    },
  ]
}

/**
 * Runs the fixed connection probes against a model built from the supplied
 * (already credential-resolved) settings. Shared by the desktop main operation
 * and the renderer's local fallback so fixtures, deadlines and progress shape
 * stay identical on every host.
 */
export async function runConnectionTest(options: ConnectionProbeOptions): Promise<ModelConnectionTestState> {
  const { providerId, modelId, settings, configs, dependencies, onStateChange, signal } = options
  const mode = options.mode ?? 'capabilities'

  if (mode === 'ping') {
    try {
      const modelInstance = getModel({ ...settings, provider: providerId, modelId }, settings, configs, dependencies)
      if (options.vision) {
        await modelInstance.chat(visionProbeMessages(), { onResultChange: () => {}, signal })
      } else {
        await modelInstance.chat([{ role: 'user', content: 'Hi' }], { onResultChange: undefined, signal })
      }
      return { testing: false, basicTest: { status: 'success' } }
    } catch (e: unknown) {
      const error = e as { responseBody?: string; message?: string }
      return {
        testing: false,
        basicTest: { status: 'error', error: error?.responseBody || error?.message || String(e) },
      }
    }
  }

  let state: ModelConnectionTestState = {
    testing: true,
    basicTest: { status: 'pending' },
    visionTest: { status: 'pending' },
    toolTest: { status: 'pending' },
  }
  if (options.modelType === 'embedding' || options.modelType === 'image')
    state = { testing: true, basicTest: { status: 'pending' } }

  onStateChange?.(state)

  try {
    const modelInstance = getModel({ ...settings, provider: providerId, modelId }, settings, configs, dependencies)

    if (options.modelType === 'embedding') {
      // Use the same model adapter as document knowledge, without probing chat/vision/tool endpoints.
      const embeddingAdapter = modelInstance as unknown as {
        getTextEmbeddingModel?: (options: CallChatCompletionOptions) => EmbeddingModel | null
      }
      const model = embeddingAdapter.getTextEmbeddingModel?.call(modelInstance, {})
      if (!model) throw new Error('This provider does not support embedding models.')
      const result = await embed({
        model,
        value: 'Embedding connection test.',
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(15000),
      })
      if (!result.embedding.length || !result.embedding.every(Number.isFinite))
        throw new Error('The embedding endpoint did not return a valid vector.')
      state = { testing: false, basicTest: { status: 'success' } }
      onStateChange?.(state)
      return state
    }

    if (options.modelType === 'image') {
      const provider = settings.providers?.[providerId]
      const quickCheck = Boolean(
        dependencies.platformType === 'desktop' &&
          provider?.useProxy &&
          /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):8188(?:\/|$)/i.test(provider.apiHost ?? '')
      )
      const images = await modelInstance.paint(
        { prompt: 'A simple blue square on a white background.', num: 1, quickCheck },
        AbortSignal.timeout(120_000)
      )
      if (!images.length) throw new Error('The image endpoint did not return an image.')
      state = { testing: false, basicTest: { status: 'success' } }
      onStateChange?.(state)
      return state
    }

    // Test 1: Basic text request
    state = await testBasicRequest(modelInstance, state, signal)
    onStateChange?.({ ...state })

    // Test 2: Vision request (if basic test passed)
    if (state.basicTest?.status === 'success') {
      state = await testVisionRequest(modelInstance, state, signal)
      onStateChange?.({ ...state })
    }

    // Test 3: Tool use request (if basic test passed)
    if (state.basicTest?.status === 'success') {
      state = await testToolUseRequest(modelInstance, state, signal)
      onStateChange?.({ ...state })
    }
    state = { ...state, testing: false }
    onStateChange?.({ ...state })
  } catch (e: unknown) {
    const error = e as { responseBody?: string }
    state = { ...state, testing: false, basicTest: { status: 'error', error: error?.responseBody || String(e) } }
    onStateChange?.({ ...state })
  }
  return state
}

async function testBasicRequest(
  modelInstance: ModelInterface,
  state: ModelConnectionTestState,
  signal?: AbortSignal
): Promise<ModelConnectionTestState> {
  try {
    await modelInstance.chat([{ role: 'user', content: 'Hi' }], { onResultChange: undefined, signal: probeSignal(signal) })

    return { ...state, basicTest: { status: 'success' } }
  } catch (e: unknown) {
    return { ...state, basicTest: { status: 'error', error: probeError(e) } }
  }
}

async function testVisionRequest(
  modelInstance: ModelInterface,
  state: ModelConnectionTestState,
  signal?: AbortSignal
): Promise<ModelConnectionTestState> {
  try {
    await modelInstance.chat(visionProbeMessages(), { onResultChange: () => {}, signal: probeSignal(signal) })
    return { ...state, visionTest: { status: 'success' } }
  } catch (e: unknown) {
    return { ...state, visionTest: { status: 'error', error: probeError(e) } }
  }
}

async function testToolUseRequest(
  modelInstance: ModelInterface,
  state: ModelConnectionTestState,
  signal?: AbortSignal
): Promise<ModelConnectionTestState> {
  try {
    await modelInstance.chat([{ role: 'user', content: 'What is the weather in Philadelphia?' }], {
      tools: testWeatherTools,
      onResultChange: () => {},
      maxSteps: 1,
      signal: probeSignal(signal),
    })
    return { ...state, toolTest: { status: 'success' } }
  } catch (e: unknown) {
    return { ...state, toolTest: { status: 'error', error: probeError(e) } }
  }
}
