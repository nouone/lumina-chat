import type { ConversationCacheCapabilities, Settings } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { describe, expect, it, vi } from 'vitest'
import {
  detectModelCapabilities,
  describeConversationCache,
  mergeDetectionPatch,
  parseModelEntry,
  parseProps,
  serverRootOrigin,
} from './model-detector'

const t = (key: string) => key

/** Captures the URLs a detection run asks the request adapter for. */
function dependenciesFor(responses: Record<string, { status: number; body: unknown }>) {
  const urls: string[] = []
  const dependencies = {
    request: {
      apiRequest: vi.fn((options: { url: string }) => {
        urls.push(options.url)
        const match = responses[options.url] ?? { status: 404, body: null }
        return Promise.resolve(new Response(JSON.stringify(match.body), { status: match.status }))
      }),
      fetchWithOptions: vi.fn(),
    },
  } as unknown as ModelDependencies
  return { dependencies, urls }
}

// Verbatim shape from a live Lamina 0.4 server.
const LAMINA_PROPS = {
  default_generation_settings: {
    n_ctx: 786432,
    params: { temperature: 0.7, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.0, n_predict: -1 },
  },
  total_slots: 1,
  model_alias: 'qwen3.8-flash-next-iq3_s',
  chat_template: '{%- if reasoning_effort is defined %}...{%- endif %}',
  chat_template_caps: {
    supports_tools: true,
    supports_tool_calls: true,
    supports_system_role: true,
    supports_parallel_tool_calls: true,
    supports_preserve_reasoning: true,
    supports_reasoning_effort: true,
  },
  modalities: { vision: true },
  models_autoload: true,
  is_sleeping: false,
  model_path: 'h:/strata/models/Qwen3.8-Flash-Next.gguf',
  build_info: 'Lamina 0.4',
  capabilities: { conversation_cache: { supported: true, mode: 'hybrid', deletion: true, naming: true } },
}

describe('serverRootOrigin', () => {
  it('strips the OpenAI-compatible path so /props resolves at the engine root', () => {
    expect(serverRootOrigin('http://localhost:8080/v1')).toBe('http://localhost:8080')
    expect(serverRootOrigin('https://example.com/api/v1')).toBe('https://example.com')
    expect(serverRootOrigin('not a url')).toBeUndefined()
  })
})

describe('parseProps', () => {
  it('reads every capability a Lamina server advertises', () => {
    const { patch, applied, engine } = parseProps(LAMINA_PROPS)
    expect(engine).toBe('Lamina 0.4')
    expect(patch.contextWindow).toBe(786432)
    expect(patch.capabilities).toEqual(['vision', 'tool_use', 'reasoning'])
    expect(patch.reasoningControl).toBe('strata')
    expect(patch.conversationCache).toEqual({ supported: true, mode: 'hybrid', deletion: true, naming: true })
    expect(applied).toEqual(['contextWindow', 'vision', 'tool_use', 'reasoningEffort', 'conversationCache'])
  })

  it('never invents a max output from n_predict: -1', () => {
    const { patch } = parseProps(LAMINA_PROPS)
    expect(patch).not.toHaveProperty('maxOutput')
  })

  it('reads a positive n_predict as an advertised ceiling', () => {
    const { patch, applied } = parseProps({
      default_generation_settings: { n_ctx: 4096, params: { n_predict: 512 } },
    })
    expect(patch.contextWindow).toBe(4096)
    expect(applied).toEqual(['contextWindow'])
  })

  it('records a false advertisement instead of leaving the field unset', () => {
    const { patch, applied } = parseProps({
      modalities: { vision: false },
      chat_template_caps: { supports_tools: false, supports_reasoning_effort: false },
    })
    expect(patch.capabilities).toBeUndefined()
    expect(patch.reasoningControl).toBeUndefined()
    expect(applied).toEqual(['vision', 'tool_use', 'reasoningEffort'])
  })

  it('keeps an unknown cache mode as-is', () => {
    const { patch } = parseProps({ capabilities: { conversation_cache: { supported: true, mode: 'kv-offload' } } })
    expect(patch.conversationCache).toEqual({ supported: true, mode: 'kv-offload' })
  })

  it('tolerates a malformed body', () => {
    for (const bad of [null, undefined, 'string', 42, []]) {
      expect(parseProps(bad)).toEqual({ patch: {}, applied: [], engine: undefined })
    }
  })
})

describe('parseModelEntry', () => {
  it('reads the /v1/models metadata llama.cpp and Lamina expose', () => {
    const { patch, applied } = parseModelEntry({
      id: 'qwen3.8-flash-next-iq3_s',
      object: 'model',
      status: { value: 'loaded' },
      meta: { n_ctx: 786432 },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    })
    expect(patch.contextWindow).toBe(786432)
    expect(patch.capabilities).toEqual(['vision'])
    expect(applied).toEqual(['contextWindow', 'vision'])
  })

  it('reads OpenRouter-style context_length and supported_parameters', () => {
    const { patch, applied } = parseModelEntry({
      id: 'deepseek-v4',
      context_length: 128000,
      supported_parameters: ['tools', 'reasoning_effort'],
    })
    expect(patch.contextWindow).toBe(128000)
    expect(patch.capabilities).toEqual(['tool_use', 'reasoning'])
    expect(patch.reasoningControl).toBe('strata')
    expect(applied).toEqual(['contextWindow', 'tool_use', 'reasoningEffort'])
  })
})

describe('mergeDetectionPatch', () => {
  it('adds detected capabilities without clearing manual ones', () => {
    const merged = mergeDetectionPatch({ capabilities: ['vision'] }, { capabilities: ['tool_use'] })
    expect(merged.capabilities).toEqual(['tool_use', 'vision'])
  })

  it('preserves stored values the server did not advertise', () => {
    const existing = {
      reasoningControl: 'strata' as const,
      conversationCache: { supported: true, mode: 'hybrid' },
    }
    expect(mergeDetectionPatch({}, existing)).toEqual(existing)
  })

  it('lets a fresh advertisement win over a stale one', () => {
    const merged = mergeDetectionPatch(
      { conversationCache: { supported: false } },
      { conversationCache: { supported: true, mode: 'hybrid' } }
    )
    expect(merged.conversationCache).toEqual({ supported: false })
  })
})

describe('describeConversationCache', () => {
  it('names the mode and the two optional capabilities', () => {
    const cache: ConversationCacheCapabilities = { supported: true, mode: 'hybrid', deletion: true, naming: false }
    expect(describeConversationCache(cache, t)).toBe('hybrid · No naming · Deletion')
  })

  it('falls back to a plain supported label when the mode is absent', () => {
    expect(describeConversationCache({ supported: true }, t)).toBe('Supported')
    expect(describeConversationCache({ supported: false }, t)).toBe('Not supported')
  })
})

describe('detectModelCapabilities', () => {
  const settings = (overrides: Partial<Settings> = {}) =>
    ({
      providers: {
        lamina: {
          apiHost: 'http://localhost:8080/v1',
          apiKey: 'abc',
          models: [{ modelId: 'qwen3.8-flash-next-iq3_s', capabilities: ['tool_use'] }],
        },
      },
      customProviders: [{ id: 'lamina', name: 'Lamina', type: 'openai', isCustom: true }],
      ...overrides,
    }) as unknown as Settings

  it('queries GET /props at the server root, not under /v1', async () => {
    const { dependencies, urls } = dependenciesFor({ 'http://localhost:8080/props': { status: 200, body: LAMINA_PROPS } })
    const result = await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    expect(urls).toEqual(['http://localhost:8080/props'])
    expect(result.source).toBe('props')
    expect(result.engine).toBe('Lamina 0.4')
    expect(result.patch.contextWindow).toBe(786432)
    expect(result.patch.conversationCache).toEqual({ supported: true, mode: 'hybrid', deletion: true, naming: true })
    expect(result.applied).toEqual(['contextWindow', 'vision', 'tool_use', 'reasoningEffort', 'conversationCache'])
    expect(result.patch).not.toHaveProperty('maxOutput')
  })

  it('sends the configured API key', async () => {
    const { dependencies } = dependenciesFor({ 'http://localhost:8080/props': { status: 200, body: LAMINA_PROPS } })
    await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    const call = (dependencies.request.apiRequest as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      headers?: Record<string, string>
    }
    expect(call.headers).toEqual({ Authorization: 'Bearer abc' })
  })

  it('falls back to GET /v1/models when /props is unsupported', async () => {
    const { dependencies, urls } = dependenciesFor({
      'http://localhost:8080/props': { status: 404, body: { error: 'not found' } },
      'http://localhost:8080/v1/models': {
        status: 200,
        body: {
          object: 'list',
          data: [
            { id: 'other-model' },
            { id: 'qwen3.8-flash-next-iq3_s', meta: { n_ctx: 32768 }, architecture: { input_modalities: ['text'] } },
          ],
        },
      },
    })
    const result = await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    expect(urls).toEqual(['http://localhost:8080/props', 'http://localhost:8080/v1/models'])
    expect(result.source).toBe('models')
    expect(result.patch.contextWindow).toBe(32768)
    expect(result.patch.conversationCache).toBeUndefined()
    // vision is stated outright (text-only); the rest were never mentioned.
    expect(result.applied).toEqual(['contextWindow', 'vision'])
  })

  it('falls back when /props answers with a non-JSON page', async () => {
    const dependencies = {
      request: {
        apiRequest: vi.fn(async ({ url }: { url: string }) =>
          url.endsWith('/props') ? new Response('<html>404</html>', { status: 200 }) : new Response(JSON.stringify({
            object: 'list',
            data: [{ id: 'qwen3.8-flash-next-iq3_s', meta: { n_ctx: 8192 } }],
          }), { status: 200 })
        ),
        fetchWithOptions: vi.fn(),
      },
    } as unknown as ModelDependencies
    const result = await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    expect(result.source).toBe('models')
    expect(result.patch.contextWindow).toBe(8192)
  })

  it('preserves existing values when neither endpoint has metadata', async () => {
    const { dependencies, urls } = dependenciesFor({})
    const result = await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    expect(urls.length).toBe(2)
    expect(result.applied).toEqual([])
    expect(result.patch.capabilities).toBeUndefined()
    expect(result.patch.contextWindow).toBeUndefined()
  })

  it('merges onto the stored model record rather than replacing it', async () => {
    const { dependencies } = dependenciesFor({
      'http://localhost:8080/props': {
        status: 200,
        body: {
          default_generation_settings: { n_ctx: 4096 },
          chat_template_caps: { supports_reasoning_effort: true },
        },
      },
    })
    const result = await detectModelCapabilities({
      providerId: 'lamina',
      modelId: 'qwen3.8-flash-next-iq3_s',
      settings: settings(),
      dependencies,
    })
    expect(result.patch.capabilities).toEqual(['tool_use', 'reasoning'])
    expect(result.patch.reasoningControl).toBe('strata')
  })

  it('reports an unusable provider instead of guessing a host', async () => {
    const { dependencies } = dependenciesFor({})
    await expect(
      detectModelCapabilities({
        providerId: 'missing',
        modelId: 'x',
        settings: settings({ providers: {} }),
        dependencies,
      })
    ).rejects.toThrow('No API host configured for this provider.')
  })
})
