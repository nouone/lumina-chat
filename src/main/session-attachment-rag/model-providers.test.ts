import { beforeEach, describe, expect, test, vi } from 'vitest'

const {
  createEmbeddingProviderFromModelStringMock,
  readForOperationMock,
  getProviderSettingsMock,
  getChatboxAPIOriginMock,
  cohereClientMock,
  dashScopeClientMock,
} = vi.hoisted(() => ({
  createEmbeddingProviderFromModelStringMock: vi.fn(),
  readForOperationMock: vi.fn(),
  getProviderSettingsMock: vi.fn(),
  getChatboxAPIOriginMock: vi.fn(),
  cohereClientMock: vi.fn(),
  dashScopeClientMock: vi.fn(),
}))

vi.mock('../knowledge-base/model-providers', () => ({
  createEmbeddingProviderFromModelString: createEmbeddingProviderFromModelStringMock,
}))

vi.mock('../store-node', () => ({
  desktopSettings: { readForOperation: readForOperationMock },
}))

vi.mock('../../shared/models', () => ({
  getProviderSettings: getProviderSettingsMock,
}))

vi.mock('../../shared/request/chatboxai_pool', () => ({
  getChatboxAPIOrigin: getChatboxAPIOriginMock,
}))

vi.mock('../knowledge-base/dashscope-rerank-client', () => ({
  DashScopeRerankClient: dashScopeClientMock,
  isDashScopeHost: vi.fn(() => false),
}))

vi.mock('cohere-ai', () => ({
  CohereClient: cohereClientMock,
}))

// Deterministic pass-through so cached provider resolution does not leak between tests.
vi.mock('../cache', () => ({
  cache: (_key: string, factory: () => unknown) => factory(),
}))

vi.mock('../adapters/sentry', () => ({
  sentry: {
    withScope: vi.fn(),
    captureException: vi.fn(),
  },
}))

let settingsFixture: Record<string, unknown>

describe('session attachment RAG model providers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    createEmbeddingProviderFromModelStringMock.mockResolvedValue({ provider: 'embedding-provider' })
    settingsFixture = {
      licenseKey: 'license-key',
      defaultEmbeddingModel: {
        provider: 'openai',
        model: 'text-embedding-3-large',
      },
    }
    readForOperationMock.mockImplementation(() => ({ status: 'ready', settings: settingsFixture }))
    getProviderSettingsMock.mockReturnValue({
      providerSetting: { apiKey: 'sk-rerank' },
      formattedApiHost: 'https://rerank.example.com',
    })
    getChatboxAPIOriginMock.mockReturnValue('https://pool.chatbox.example')
  })

  test('resolves embedding provider from the operation settings snapshot', async () => {
    const { getSessionAttachmentEmbeddingProviderWithResolution } = await import('./model-providers')

    const resolution = await getSessionAttachmentEmbeddingProviderWithResolution()

    expect(readForOperationMock).toHaveBeenCalled()
    expect(createEmbeddingProviderFromModelStringMock).toHaveBeenCalledWith('openai:text-embedding-3-large')
    expect(resolution).toMatchObject({
      modelString: 'openai:text-embedding-3-large',
      source: 'default-embedding-model',
    })
  })

  test('falls back to the license-backed Chatbox AI embedding default without a configured model', async () => {
    settingsFixture = { licenseKey: 'license-key' }
    const { getSessionAttachmentEmbeddingProviderWithResolution } = await import('./model-providers')

    const resolution = await getSessionAttachmentEmbeddingProviderWithResolution()

    expect(createEmbeddingProviderFromModelStringMock).toHaveBeenCalledWith('chatbox-ai:text-embedding-3-small')
    expect(resolution).toMatchObject({
      modelString: 'chatbox-ai:text-embedding-3-small',
      source: 'chatbox-ai-license',
    })
  })

  test('fails when neither a default embedding model nor a license key exists', async () => {
    settingsFixture = {}
    const { getSessionAttachmentEmbeddingProviderWithResolution } = await import('./model-providers')

    await expect(getSessionAttachmentEmbeddingProviderWithResolution()).rejects.toThrow(
      'session attachment embedding model not set'
    )
  })

  test('resolves rerank credentials from the operation settings snapshot', async () => {
    const { getSessionAttachmentRerankProvider } = await import('./model-providers')

    const result = await getSessionAttachmentRerankProvider('openai:text-rerank-1')

    expect(readForOperationMock).toHaveBeenCalled()
    expect(getProviderSettingsMock).toHaveBeenCalledWith(
      { ...settingsFixture, provider: 'openai', modelId: 'text-rerank-1' },
      settingsFixture
    )
    expect(cohereClientMock).toHaveBeenCalledWith({
      environment: 'https://rerank.example.com',
      token: 'sk-rerank',
    })
    expect(result).toMatchObject({ modelId: 'text-rerank-1' })
    expect(dashScopeClientMock).not.toHaveBeenCalled()
  })

  test('uses the license key and pooled origin for the Chatbox AI rerank provider', async () => {
    const { getSessionAttachmentRerankProvider } = await import('./model-providers')

    await getSessionAttachmentRerankProvider('chatbox-ai:rerank-v3')

    expect(cohereClientMock).toHaveBeenCalledWith({
      environment: 'https://pool.chatbox.example',
      token: 'license-key',
    })
  })

  test('throws a missing-token error when the rerank provider has no credential', async () => {
    getProviderSettingsMock.mockReturnValue({
      providerSetting: { apiKey: undefined },
      formattedApiHost: 'https://rerank.example.com',
    })
    const { getSessionAttachmentRerankProvider } = await import('./model-providers')

    await expect(getSessionAttachmentRerankProvider('openai:text-rerank-1')).rejects.toThrow(
      'Missing token for rerank provider: openai'
    )
    expect(cohereClientMock).not.toHaveBeenCalled()
  })
})