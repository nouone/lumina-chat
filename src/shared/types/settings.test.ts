import { describe, expect, test } from 'vitest'
import { settings as defaultSettings } from '../defaults'
import {
  combineMemoryStateTokens,
  EFFECTIVE_MEMORY_STATE_TOKEN_MAX_CHARS,
  MEMORY_STATE_TOKEN_MAX_CHARS,
} from './agent-persona'
import { ProviderModelInfoSchema, SessionSettingsSchema, SettingsSchema } from './settings'
import { MessageSchema } from './session'

describe('Executor-Judge settings', () => {
  test('defaults to disabled everywhere', () => {
    expect(SessionSettingsSchema.parse({}).executorJudge).toBeUndefined()
    expect(SettingsSchema.parse(defaultSettings()).executorJudge).toBeUndefined()
  })

  test('round-trips a full per-chat override', () => {
    const parsed = SessionSettingsSchema.parse({
      executorJudge: {
        enabled: true,
        mode: 'supervised',
        judgeProvider: 'chatgpt-subscription',
        judgeModelId: 'gpt-5',
        maxCycles: 2,
      },
    })
    expect(parsed.executorJudge).toEqual({
      enabled: true,
      mode: 'supervised',
      judgeProvider: 'chatgpt-subscription',
      judgeModelId: 'gpt-5',
      maxCycles: 2,
    })
  })

  test('drops unknown modes and out-of-range cycles instead of failing the whole settings', () => {
    const parsed = SessionSettingsSchema.parse({
      executorJudge: { enabled: true, mode: 'turbo', maxCycles: 99 },
    })
    expect(parsed.executorJudge?.enabled).toBe(true)
    expect(parsed.executorJudge?.mode).toBeUndefined()
    expect(parsed.executorJudge?.maxCycles).toBeUndefined()
  })

  test('an Executor-Judge part survives a message round-trip', () => {
    const message = MessageSchema.parse({
      id: 'm1',
      role: 'assistant',
      timestamp: 1,
      contentParts: [
        { type: 'text', text: 'work' },
        {
          type: 'executor-judge',
          runId: 'ej-1',
          mode: 'supervised',
          status: 'pass',
          cycle: 2,
          maxCycles: 3,
          summary: 'verified',
          judgeModel: 'chatgpt-subscription:gpt-5',
          executorUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          judgeUsage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
        },
      ],
    })
    const part = message.contentParts[1]
    expect(part.type).toBe('executor-judge')
    if (part.type !== 'executor-judge') throw new Error('unreachable')
    expect(part.status).toBe('pass')
    expect(part.judgeUsage?.totalTokens).toBe(8)
  })

  test('an unknown executor-judge status is rejected', () => {
    expect(() =>
      MessageSchema.parse({
        id: 'm2',
        role: 'assistant',
        timestamp: 1,
        contentParts: [{ type: 'executor-judge', runId: 'ej-2', mode: 'manual', status: 'exploded', cycle: 1, maxCycles: 3 }],
      })
    ).toThrow()
  })
})

test('persists the Strata protocol opt-in and ignores unknown protocols', () => {
  const model = { modelId: 'strata-local', reasoningControl: 'strata' }
  expect(ProviderModelInfoSchema.parse(JSON.parse(JSON.stringify(model))).reasoningControl).toBe('strata')
  expect(ProviderModelInfoSchema.parse({ modelId: 'old-model' }).reasoningControl).toBeUndefined()
  expect(ProviderModelInfoSchema.parse({ ...model, reasoningControl: 'unknown' }).reasoningControl).toBeUndefined()
})

test('persists detected conversation-cache capabilities and keeps unknown modes', () => {
  const model = {
    modelId: 'lamina-local',
    conversationCache: { supported: true, mode: 'hybrid', deletion: true, naming: false },
  }
  expect(ProviderModelInfoSchema.parse(JSON.parse(JSON.stringify(model))).conversationCache).toEqual(
    model.conversationCache
  )
  expect(ProviderModelInfoSchema.parse({ modelId: 'old-model' }).conversationCache).toBeUndefined()
  // An engine strategy this build has never seen must still round-trip.
  expect(
    ProviderModelInfoSchema.parse({ modelId: 'future', conversationCache: { supported: true, mode: 'kv-offload' } })
      .conversationCache?.mode
  ).toBe('kv-offload')
  expect(ProviderModelInfoSchema.parse({ modelId: 'bad', conversationCache: { supported: 'yes' } }).conversationCache)
    .toBeUndefined()
})

test('SessionSettingsSchema preserves the largest effective memory state token', () => {
  const componentToken = 'x'.repeat(MEMORY_STATE_TOKEN_MAX_CHARS)
  const effectiveToken = combineMemoryStateTokens(componentToken, componentToken)
  const parsed = SessionSettingsSchema.parse({
    sessionPromptContextSnapshot: {
      version: 1,
      soul: '',
      memories: [],
      memoryStateToken: effectiveToken,
      workspaceInstructions: '',
      workspaceDirectories: [],
      capturedAt: 1,
    },
  })

  expect(effectiveToken).toHaveLength(EFFECTIVE_MEMORY_STATE_TOKEN_MAX_CHARS)
  expect(parsed.sessionPromptContextSnapshot?.memoryStateToken).toBe(effectiveToken)
})

describe('SessionSettingsSchema max output tokens', () => {
  test.each([0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'treats %s as unset',
    (maxTokens) => {
      expect(SessionSettingsSchema.parse({ maxTokens }).maxTokens).toBeUndefined()
    }
  )

  test.each([undefined, 1, 4096])('preserves valid value %s', (maxTokens) => {
    expect(SessionSettingsSchema.parse({ maxTokens }).maxTokens).toBe(maxTokens)
  })
})

describe('SettingsSchema RAG default models', () => {
  test('parses default embedding and rerank model selections', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      defaultEmbeddingModel: {
        provider: 'openai',
        model: 'text-embedding-3-small',
      },
      defaultRerankModel: {
        provider: 'cohere',
        model: 'rerank-v3.5',
      },
    })

    expect(parsed.defaultEmbeddingModel).toEqual({
      provider: 'openai',
      model: 'text-embedding-3-small',
    })
    expect(parsed.defaultRerankModel).toEqual({
      provider: 'cohere',
      model: 'rerank-v3.5',
    })
  })

  test('defaults leave RAG model fallbacks unset', () => {
    const parsed = SettingsSchema.parse(defaultSettings())

    expect(parsed.defaultEmbeddingModel).toBeUndefined()
    expect(parsed.defaultRerankModel).toBeUndefined()
  })
})

describe('SettingsSchema MCP protocol mode', () => {
  test.each(['auto', 'legacy'] as const)('parses %s protocol mode', (protocolMode) => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      mcp: {
        enabledBuiltinServers: [],
        servers: [
          {
            id: 'custom-mcp',
            name: 'Custom MCP',
            enabled: true,
            protocolMode,
            transport: { type: 'http', url: 'https://example.com/mcp' },
          },
        ],
      },
    })

    expect(parsed.mcp.servers[0].protocolMode).toBe(protocolMode)
  })

  test('keeps the protocol mode absent for existing custom servers', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      mcp: {
        enabledBuiltinServers: [],
        servers: [
          {
            id: 'legacy-mcp',
            name: 'Legacy MCP',
            enabled: true,
            transport: { type: 'http', url: 'https://example.com/mcp' },
          },
        ],
      },
    })

    expect(parsed.mcp.servers[0].protocolMode).toBeUndefined()
  })

  test('treats an unknown protocol mode as legacy-compatible configuration', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      mcp: {
        enabledBuiltinServers: [],
        servers: [
          {
            id: 'unknown-protocol-mcp',
            name: 'Unknown protocol MCP',
            enabled: true,
            protocolMode: 'unknown',
            transport: { type: 'http', url: 'https://example.com/mcp' },
          },
        ],
      },
    })

    expect(parsed.mcp.servers[0].protocolMode).toBeUndefined()
  })
})

describe('SettingsSchema new message scroll behavior', () => {
  test('defaults new message auto-scroll to top to disabled for existing settings', () => {
    const { autoScrollNewMessagesToTop: _unset, ...legacySettings } = defaultSettings()

    expect(SettingsSchema.parse(legacySettings).autoScrollNewMessagesToTop).toBe(false)
  })
})

describe('SettingsSchema Web Search preference', () => {
  test.each([true, false])('preserves explicit %s in global and session settings', (webBrowsing) => {
    expect(SettingsSchema.parse({ ...defaultSettings(), webBrowsing }).webBrowsing).toBe(webBrowsing)
    expect(SessionSettingsSchema.parse({ webBrowsing }).webBrowsing).toBe(webBrowsing)
  })

  test('keeps missing preferences unset and drops malformed values', () => {
    expect(SettingsSchema.parse(defaultSettings()).webBrowsing).toBeUndefined()
    expect(SessionSettingsSchema.parse({}).webBrowsing).toBeUndefined()
    expect(SessionSettingsSchema.parse({ webBrowsing: 'enabled' }).webBrowsing).toBeUndefined()
  })
})

describe('SettingsSchema background image opacity', () => {
  test('uses the original opacity for existing settings', () => {
    const legacySettings: Record<string, unknown> = { ...defaultSettings() }
    delete legacySettings.backgroundImageOpacity

    expect(SettingsSchema.parse(legacySettings).backgroundImageOpacity).toBe(0.16)
  })
})

describe('SettingsSchema new message scroll behavior', () => {
  test('defaults new message auto-scroll to top to disabled for existing settings', () => {
    const { autoScrollNewMessagesToTop: _unset, ...legacySettings } = defaultSettings()

    expect(SettingsSchema.parse(legacySettings).autoScrollNewMessagesToTop).toBe(false)
  })
})

describe('SettingsSchema shortcut compatibility', () => {
  test('adds the new thread shortcut when loading settings without the historical key', () => {
    const shortcuts: Record<string, unknown> = { ...defaultSettings().shortcuts }
    delete shortcuts.messageListRefreshContext

    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      shortcuts,
    })

    expect(parsed.shortcuts.messageListRefreshContext).toBe('mod+shift+n')
  })

  test('migrates the removed cmd+r shortcut to cmd+shift+n', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      shortcuts: {
        ...defaultSettings().shortcuts,
        messageListRefreshContext: 'mod+r',
      },
    })

    expect(parsed.shortcuts.messageListRefreshContext).toBe('mod+shift+n')
  })

  test('moves the old image creator shortcut away from cmd+shift+n', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      shortcuts: {
        ...defaultSettings().shortcuts,
        newPictureChat: 'mod+shift+n',
      },
    })

    expect(parsed.shortcuts.newPictureChat).toBe('')
  })
})

describe('SettingsSchema VibeDrop publication history', () => {
  test('parses session publication metadata without a schema migration', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      vibedropSessionPublications: {
        'session-1': [
          {
            slug: 'site-1',
            url: 'https://site-1.vibedrop.site',
            visibility: 'public',
            uniqueId: 'artifact-1',
            updatedAt: 1,
          },
        ],
      },
    })

    expect(parsed.vibedropSessionPublications?.['session-1']?.[0]).toEqual({
      slug: 'site-1',
      url: 'https://site-1.vibedrop.site',
      visibility: 'public',
      uniqueId: 'artifact-1',
      updatedAt: 1,
    })
  })

  test('ignores malformed publication history from older or external settings', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      vibedropSessionPublications: {
        'session-1': [{ slug: 'site-1' }],
      },
    })

    expect(parsed.vibedropSessionPublications).toBeUndefined()
  })
})

describe('SessionSettingsSchema per-model provider options', () => {
  test('parses the per-model map alongside the legacy shared field', () => {
    const parsed = SessionSettingsSchema.parse({
      provider: 'chatbox-ai',
      modelId: 'deepseek-v4-pro',
      providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'max' } },
      providerOptionsByModel: {
        'chatbox-ai:deepseek-v4-pro': { claude: { thinking: { type: 'enabled' }, effort: 'max' } },
        'chatbox-ai:claude-sonnet-4-20250514': { claude: { thinking: { type: 'enabled', budgetTokens: 4096 } } },
      },
    })

    expect(parsed.providerOptionsByModel?.['chatbox-ai:deepseek-v4-pro']?.claude?.effort).toBe('max')
    expect(parsed.providerOptionsByModel?.['chatbox-ai:claude-sonnet-4-20250514']?.claude?.thinking?.budgetTokens).toBe(
      4096
    )
  })

  test('drops an invalid map without failing the whole settings parse', () => {
    const parsed = SessionSettingsSchema.parse({
      provider: 'chatbox-ai',
      providerOptionsByModel: 'not-a-map',
    })

    expect(parsed.providerOptionsByModel).toBeUndefined()
    expect(parsed.provider).toBe('chatbox-ai')
  })
})

describe('SessionSettingsSchema Claude prompt cache TTL', () => {
  test.each(['5m', '1h'] as const)('accepts %s', (claudePromptCacheTTL) => {
    expect(SessionSettingsSchema.parse({ claudePromptCacheTTL }).claudePromptCacheTTL).toBe(claudePromptCacheTTL)
  })

  test('uses the provider default for missing or invalid values', () => {
    expect(SessionSettingsSchema.parse({}).claudePromptCacheTTL).toBeUndefined()
    expect(SessionSettingsSchema.parse({ claudePromptCacheTTL: 'auto' }).claudePromptCacheTTL).toBeUndefined()
  })
})

describe('SessionSettingsSchema command approval mode', () => {
  test.each(['always_ask', 'smart', 'full_access'] as const)('accepts %s', (commandApprovalMode) => {
    expect(SessionSettingsSchema.parse({ commandApprovalMode }).commandApprovalMode).toBe(commandApprovalMode)
  })

  test('drops an unknown mode while retaining the legacy full-access field', () => {
    const parsed = SessionSettingsSchema.parse({ commandApprovalMode: 'unknown', agentFullAccess: true })

    expect(parsed.commandApprovalMode).toBeUndefined()
    expect(parsed.agentFullAccess).toBe(true)
  })
})

describe('SettingsSchema mcp servers', () => {
  const validServer = {
    id: 'srv-1',
    name: 'Valid',
    enabled: true,
    transport: { type: 'http', url: 'https://example.com/mcp' },
  }

  test('drops malformed server entries and keeps valid ones', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      mcp: {
        servers: [
          { name: 'Missing id', enabled: true, transport: { type: 'stdio', command: 'x', args: [] } },
          validServer,
        ],
        enabledBuiltinServers: [],
      },
    })
    expect(parsed.mcp.servers).toEqual([validServer])
  })

  test('falls back to an empty list when servers is not an array', () => {
    const parsed = SettingsSchema.parse({
      ...defaultSettings(),
      mcp: { servers: 'broken', enabledBuiltinServers: 'broken' },
    })
    expect(parsed.mcp.servers).toEqual([])
    expect(parsed.mcp.enabledBuiltinServers).toEqual([])
  })
})

test('old reporting and auto-update consent cannot re-enable removed Lite services', () => {
  const parsed = SettingsSchema.parse({ ...defaultSettings(), allowReportingAndTracking: true, autoUpdate: true })
  expect(parsed.allowReportingAndTracking).toBe(false)
  expect(parsed.autoUpdate).toBe(false)
})

test('removes saved vendor search/MCP choices while preserving configured Tavily', () => {
  const settings = defaultSettings()
  const parsed = SettingsSchema.parse({
    ...settings,
    extension: { ...settings.extension, webSearch: { ...settings.extension.webSearch, provider: 'build-in' } },
    mcp: { ...settings.mcp, enabledBuiltinServers: ['vendor-server'] },
  })
  expect(parsed.extension.webSearch.provider).toBe('bing')
  expect(parsed.mcp.enabledBuiltinServers).toEqual([])
  const tavily = SettingsSchema.parse({
    ...settings,
    extension: {
      ...settings.extension,
      webSearch: { ...settings.extension.webSearch, provider: 'tavily', tavilyApiKey: 'configured-key' },
    },
  })
  expect(tavily.extension.webSearch.provider).toBe('tavily')
  expect(tavily.extension.webSearch.tavilyApiKey).toBe('configured-key')
})

test('uses local Kokoro defaults while preserving explicit speech preferences', () => {
  expect(defaultSettings().textToSpeech).toMatchObject({
    enabled: true,
    apiBaseUrl: 'http://localhost:8880',
    model: 'kokoro',
    voice: 'af_heart',
    speed: 1.1,
    autoRead: false,
  })
  const old = { ...defaultSettings() } as Record<string, unknown>
  delete old.textToSpeech
  expect(SettingsSchema.parse(old).textToSpeech).toMatchObject({ model: 'kokoro', speed: 1.1 })
  expect(
    SettingsSchema.parse({ ...old, textToSpeech: { enabled: false, speed: 0.9, voice: 'chosen-voice' } }).textToSpeech
  ).toMatchObject({ enabled: false, speed: 0.9, voice: 'chosen-voice' })
})
