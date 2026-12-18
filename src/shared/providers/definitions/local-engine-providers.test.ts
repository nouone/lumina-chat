// Registry contract for the built-in local engine providers: registration,
// loopback defaults, credential-free usage, and - for Lamina - the transport
// that keeps lamina_conversation_id on the wire.
import { resolveProviderConcurrency } from '../../inference/provider-concurrency'
import { CONVERSATION_ID_FIELD } from '../../models/utils/conversation-id'
import type { ProviderModelInfo } from '../../types'
import type { ModelDependencies } from '../../types/adapters'
import type { SentryScope } from '../../utils/sentry_adapter'
import { vi } from 'vitest'
import { describe, expect, it } from 'vitest'
import { getProviderDefinition, getSystemProviders } from '../index'
import type { CreateModelConfig } from '../types'
import { basaltProvider } from './basalt'
import { laminaProvider } from './lamina'
import { llamaCppProvider } from './llama-cpp'
import { mayaProvider } from './maya'
import { strataProvider } from './strata'
import CustomOpenAI from './models/custom-openai'

const ENGINES = [
  { definition: basaltProvider, id: 'basalt', name: 'Basalt', apiHost: 'http://127.0.0.1:8081' },
  // Lamina's server default is params.hpp kDefaultPort = 8095.
  { definition: laminaProvider, id: 'lamina', name: 'Lamina', apiHost: 'http://127.0.0.1:8095' },
  // Strata's engine server default ("strata launch", port 8080).
  { definition: strataProvider, id: 'strata', name: 'Strata', apiHost: 'http://127.0.0.1:8080' },
  // The llama.cpp server and Maya both default to 8080: users set their own host.
  { definition: llamaCppProvider, id: 'llama-cpp', name: 'llama.cpp Server', apiHost: 'http://127.0.0.1:8080' },
  { definition: mayaProvider, id: 'maya', name: 'Maya', apiHost: 'http://127.0.0.1:8080' },
]

function createDependencies(): ModelDependencies {
  return {
    request: { apiRequest: vi.fn(), fetchWithOptions: vi.fn() },
    storage: { saveImage: vi.fn(), getImage: vi.fn() },
    sentry: {
      captureException: vi.fn(),
      withScope: vi.fn((callback: (scope: SentryScope) => void) => callback({ setTag: vi.fn(), setExtra: vi.fn() })),
    },
    getRemoteConfig: vi.fn(),
    platformType: 'desktop',
  }
}

function createConfig(providerId: string, apiHost: string, dependencies: ModelDependencies): CreateModelConfig {
  const model: ProviderModelInfo = { modelId: 'qwen-local', type: 'chat', apiStyle: 'openai' }
  return {
    settings: { provider: providerId, modelId: model.modelId },
    globalSettings: { providers: {} },
    config: { uuid: '' },
    dependencies,
    providerSetting: {},
    formattedApiHost: apiHost,
    formattedApiPath: '/chat/completions',
    model,
    effectiveApiKey: '',
  } as unknown as CreateModelConfig
}

describe('built-in local engine providers', () => {
  it.each(ENGINES)('registers $name with its loopback default host', ({ definition, id, name, apiHost }) => {
    expect(getProviderDefinition(id)).toBeDefined()
    expect(definition.id).toBe(id)
    expect(definition.name).toBe(name)
    expect(definition.defaultSettings?.apiHost).toBe(apiHost)
  })

  it('includes all five engines in the system provider list', () => {
    const ids = getSystemProviders().map((provider) => provider.id)
    for (const { id } of ENGINES) expect(ids).toContain(id)
  })

  it.each(ENGINES)('defaults $name to loopback concurrency (1)', ({ id }) => {
    expect(resolveProviderConcurrency(id, { providers: {} })).toBe(1)
    expect(resolveProviderConcurrency(id, { providers: { [id]: { apiHost: 'http://127.0.0.1:8080' } } })).toBe(1)
  })

  it.each(ENGINES)('uses the credential-free CustomOpenAI transport for $name', ({ definition }) => {
    const model = definition.createModel(createConfig(definition.id, 'http://127.0.0.1:8080/v1', createDependencies()))
    expect(model).toBeInstanceOf(CustomOpenAI)
  })

  it('names models like LM Studio does', () => {
    for (const { definition, name } of ENGINES) {
      expect(definition.getDisplayName?.('m1', { models: [{ modelId: 'm1', nickname: 'My Model' }] })).toBe(
        `${name === 'llama.cpp Server' ? 'llama.cpp' : name} (My Model)`
      )
    }
  })

  it('sends lamina_conversation_id from the Lamina provider model', async () => {
    let body: Record<string, unknown> = {}
    const dependencies = createDependencies()
    dependencies.request.apiRequest = vi.fn((request) => {
      body = JSON.parse(String(request.body))
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'test',
            object: 'chat.completion',
            created: 0,
            model: 'qwen-local',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      )
    })
    const model = laminaProvider.createModel(
      createConfig('lamina', 'http://127.0.0.1:8095/v1', dependencies)
    ) as unknown as {
      getChatModel(options: { sessionId: string; conversationCacheKey?: boolean }): {
        doGenerate(options: unknown): Promise<unknown>
      }
    }
    await model.getChatModel({ sessionId: 'chat-lamina', conversationCacheKey: true }).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })
    expect(body[CONVERSATION_ID_FIELD]).toBe('chat-lamina')
  })
})
