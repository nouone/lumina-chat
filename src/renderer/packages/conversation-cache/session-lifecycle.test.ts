// The wiring, end to end: a chat renamed and deleted by a real SessionService over
// in-memory stores, observed by the real lifecycle handler, driving the real
// capability gate, key derivation and payload shape. Only the HTTP transport is a
// stand-in, so this also pins the ordering the deletion hook depends on: the
// session still reads at session-will-delete, which is where its engine is found.
import { createHash } from 'node:crypto'
import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import { createTestSession, InMemorySessionRepository } from '@chatbox/core/testing'
import type { SessionSettings, Settings } from '@shared/types'
import { ModelProviderType } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const SESSION = 'e2e01'
const CUSTOM_ID = 'lamina-local'

const harness = vi.hoisted(() => ({
  sent: [] as { method: string; path: string; body?: Record<string, string> }[],
  settings: async (_sessionId: string): Promise<SessionSettings> => ({}),
}))

vi.mock('@/packages/conversation-cache', async () => {
  const { createConversationCacheSync } = await import('./cache-sync')
  const settings = {
    provider: CUSTOM_ID,
    modelId: 'qwen3.8-flash-next-iq3_s',
    providers: {
      [CUSTOM_ID]: {
        apiHost: 'http://127.0.0.1:8080/v1',
        models: [{ modelId: 'qwen3.8-flash-next-iq3_s' }],
      },
    },
    customProviders: [{ id: CUSTOM_ID, name: 'Lamina', type: ModelProviderType.OpenAI, isCustom: true }],
  } as unknown as Settings
  return {
    conversationCacheSync: createConversationCacheSync({
      getSettings: () => settings,
      getSessionSettings: (sessionId) => harness.settings(sessionId),
      platformType: 'desktop',
      transport: {
        request: (request) => {
          harness.sent.push({ method: request.method, path: request.path, body: request.body })
          if (request.method === 'GET') {
            return Promise.resolve({
              status: 200,
              body: {
                capabilities: {
                  conversation_cache: {
                    supported: true,
                    mode: 'hybrid',
                    naming: true,
                    deletion: true,
                    delete: { endpoint: '/api/cache-delete', method: 'POST', parameter: 'hash' },
                    set_name: {
                      endpoint: '/api/conversation-name',
                      method: 'POST',
                      hash_parameter: 'hash',
                      name_parameter: 'name',
                    },
                  },
                },
              },
            })
          }
          return Promise.resolve({ status: 200, body: { status: 'ok' } })
        },
      },
    }),
  }
})

// The same host mocks session-ui-effects.test.ts uses: this suite cares about the
// cache calls, not about the browser page or RAG cleanup beside them.
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { generationRuntime: { abort: vi.fn() } },
}))
vi.mock('@/packages/session-startup-recovery', () => ({ sessionStartupRecovery: { forget: vi.fn() } }))
vi.mock('@/platform', () => ({
  default: { type: 'desktop', builtInBrowser: { forSession: () => ({ dispose: vi.fn() }) } },
}))
vi.mock('@/stores/session/naming', () => ({
  clearSessionNameGenerationState: vi.fn(),
  syncSessionAutoTitle: vi.fn(),
  syncSessionAutoTitleOnOpen: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/stores/sessionActivityStore', () => ({ clearSessionActivity: vi.fn() }))
vi.mock('@/stores/uiStore', () => ({
  uiStore: {
    getState: () => ({
      clearSessionWebBrowsing: vi.fn(),
      removeSessionKnowledgeBase: vi.fn(),
      clearSessionAgentMode: vi.fn(),
      clearSessionPanel: vi.fn(),
    }),
  },
}))

const { registerSessionUiEffects } = await import('@/presentation/session/session-ui-effects')

function expectedHash(sessionId: string): string {
  return createHash('sha256').update(`client:${sessionId}`, 'utf8').digest('hex')
}

function posts(path: string) {
  return harness.sent.filter((request) => request.method === 'POST' && request.path === path)
}

/**
 * The handler dispatches cache calls detached (a slow engine must never delay a
 * chat operation), so a test has to let that work land before asserting.
 */
async function settle(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index++) await new Promise((resolve) => setImmediate(resolve))
}

function createService() {
  const repository = new InMemorySessionRepository()
  const events = new SessionEventBus()
  const service = new SessionService(repository, new SessionWriteCoordinator(repository), events, {
    createId: () => 'next-id',
    now: () => 100,
  })
  return { repository, events, service }
}

describe('conversation cache beside the session lifecycle', () => {
  beforeEach(() => {
    harness.sent.length = 0
    harness.settings = async () => ({})
  })

  it('re-labels the chat on rename and clears its entries on deletion', async () => {
    const { repository, events, service } = createService()
    harness.settings = async (sessionId) => {
      const read = await service.readSessionMessages({ sessionId, messageIds: [] })
      return read?.header.settings ?? {}
    }
    const unsubscribe = registerSessionUiEffects(events)

    await repository.seedSession({
      ...createTestSession(SESSION),
      settings: { provider: CUSTOM_ID, modelId: 'qwen3.8-flash-next-iq3_s' },
      messages: [{ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'hello' }] }],
    })

    // A write that leaves the title alone costs nothing, not even a capability read.
    await service.updateSessionHeader(SESSION, { starred: true })
    await settle()
    expect(harness.sent).toEqual([])

    await service.updateSessionHeader(SESSION, { name: 'Renamed chat' })
    await settle()
    expect(posts('/api/conversation-name').map((request) => request.body)).toEqual([
      { hash: expectedHash(SESSION), name: 'Renamed chat' },
    ])
    // the engine root was discovered once and reused
    expect(harness.sent.filter((request) => request.path === '/props')).toHaveLength(1)

    harness.sent.length = 0
    await service.deleteSession(SESSION)
    await settle()
    expect(harness.sent.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /api/cache-delete',
      'POST /api/conversation-name',
    ])
    expect(posts('/api/cache-delete').map((request) => request.body)).toEqual([{ hash: expectedHash(SESSION) }])
    expect(posts('/api/conversation-name').map((request) => request.body)).toEqual([
      { hash: expectedHash(SESSION), name: '' },
    ])

    // After the rows are gone the provider can no longer be read: which is why the
    // capture happens on session-will-delete, above.
    expect(await service.readSessionMessages({ sessionId: SESSION, messageIds: [] })).toBeNull()

    unsubscribe()
  })

  it('leaves a chat on a non-advertising engine alone', async () => {
    const { repository, events, service } = createService()
    const unsubscribe = registerSessionUiEffects(events)
    await repository.seedSession(createTestSession(SESSION))
    await service.updateSessionHeader(SESSION, { name: 'First' })
    await service.updateSessionHeader(SESSION, { name: 'Second' })
    await service.deleteSession(SESSION)
    await settle()
    // no session settings to read, so no target and no request at all
    expect(harness.sent).toEqual([])
    unsubscribe()
  })
})
