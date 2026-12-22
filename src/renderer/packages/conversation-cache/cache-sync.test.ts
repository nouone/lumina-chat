// Proves the cache control calls are capability-gated and keyed on the session id:
// a rename re-labels the conversation that id owns, a deletion drops its entries,
// and a server that advertises nothing (or is unreachable) changes nothing about
// the chat. A route that advertises pill addressing gets the id itself; one that
// states no formats gets the hash the engine derives from it, and a pill the engine
// cannot resolve falls back to that hash.
import { createHash } from 'node:crypto'
import type { Settings } from '@shared/types'
import { ModelProviderType } from '@shared/types'
import { describe, expect, it } from 'vitest'
import {
  type ConversationCacheRequest,
  type ConversationCacheResponse,
  createConversationCacheSync,
  servesLocalEngine,
} from './cache-sync'

const SESSION = '7f3a9c21'
const OTHER = 'a1b2c3d4'
// A chat created before ids were shortened: too long for a pill, so only its hash
// can address it.
const LEGACY = '9f2c4e6a8b0d1f3a5c7e9b1d3f5a7c9e'
const CUSTOM_ID = 'lamina-local'

// An engine whose routes state no accepted formats: only the derived hash is safe.
const CAPABLE_PROPS = {
  model_alias: 'qwen3.8-flash-next-iq3_s',
  capabilities: {
    conversation_cache: {
      supported: true,
      mode: 'hybrid',
      deletion: true,
      naming: true,
      delete: { endpoint: '/api/cache-delete', method: 'POST', parameter: 'hash', location: 'json_body' },
      set_name: {
        endpoint: '/api/conversation-name',
        method: 'POST',
        location: 'json_body',
        hash_parameter: 'hash',
        name_parameter: 'name',
      },
    },
  },
}

// The same server with the stored-title read advertised: GET /api/prompt-title
// answers { found, title } for the hash the client derives from the session id.
const LOOKUP_PROPS = {
  ...CAPABLE_PROPS,
  capabilities: {
    conversation_cache: {
      ...CAPABLE_PROPS.capabilities.conversation_cache,
      get: { endpoint: '/api/prompt-title', method: 'GET', parameter: 'hash' },
    },
  },
}

// The body a live Lamina answers today: both routes take the pill ID the Monitor
// shows, which for a chat that sends lamina_conversation_id is its session id.
const PILL_PROPS = {
  model_alias: 'qwen3.8-flash-next-iq3_s',
  capabilities: {
    conversation_cache: {
      supported: true,
      mode: 'hybrid',
      deletion: true,
      naming: true,
      delete: {
        endpoint: '/api/cache-delete',
        method: 'POST',
        parameter: 'hash',
        location: 'json_body',
        format: 'lowercase_sha256_hex',
        formats: ['lowercase_sha256_hex', 'cache_pill_id'],
        pill_id_max_length: 8,
      },
      set_name: {
        endpoint: '/api/conversation-name',
        method: 'POST',
        location: 'json_body',
        hash_parameter: 'hash',
        name_parameter: 'name',
        formats: ['lowercase_sha256_hex', 'cache_pill_id'],
        pill_id_max_length: 8,
      },
    },
  },
}

function expectedHash(sessionId: string): string {
  return createHash('sha256').update(`client:${sessionId}`, 'utf8').digest('hex')
}

/** Lets the detached control calls, including the hash derivation, land. */
async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index++) await new Promise((resolve) => setImmediate(resolve))
}

function settingsFor(apiHost: string, conversationCache?: { supported: boolean }): Settings {
  return {
    provider: CUSTOM_ID,
    modelId: 'qwen3.8-flash-next-iq3_s',
    providers: {
      [CUSTOM_ID]: {
        apiHost,
        apiKey: 'local-key',
        models: [{ modelId: 'qwen3.8-flash-next-iq3_s', ...(conversationCache ? { conversationCache } : {}) }],
      },
    },
    customProviders: [{ id: CUSTOM_ID, name: 'Lamina', type: ModelProviderType.OpenAI, isCustom: true }],
  } as unknown as Settings
}

interface Harness {
  sent: ConversationCacheRequest[]
  sync: ReturnType<typeof createConversationCacheSync>
  logs: { message: string; context?: Record<string, unknown> }[]
  setNow(value: number): void
}

function harness(
  options: {
    apiHost?: string
    conversationCache?: { supported: boolean }
    propsBody?: unknown
    propsStatus?: number
    controlStatus?: number
    /** Answers one control call by what it sent, e.g. a pill the engine cannot resolve. */
    controlStatusFor?: (body: Record<string, string> | undefined) => number
    failTransport?: boolean
    now?: number
    /** The answer a non-/props GET (the stored-title read) gets. */
    titleRead?: { status?: number; body?: unknown }
    /** The capability read succeeds but the stored-title read never lands. */
    failTitleRead?: boolean
  } = {}
): Harness {
  const sent: ConversationCacheRequest[] = []
  const logs: { message: string; context?: Record<string, unknown> }[] = []
  let clock = options.now ?? 1_000_000
  const sync = createConversationCacheSync({
    getSettings: () => settingsFor(options.apiHost ?? 'http://127.0.0.1:8080/v1', options.conversationCache),
    getSessionSettings: async () => ({ provider: CUSTOM_ID, modelId: 'qwen3.8-flash-next-iq3_s' }),
    platformType: 'desktop',
    log: (message, context) => logs.push({ message, context }),
    now: () => clock,
    propsTtlMs: 60_000,
    transport: {
      request(request): Promise<ConversationCacheResponse> {
        sent.push(request)
        if (options.failTransport) return Promise.reject(new Error('ECONNREFUSED'))
        if (request.method === 'GET') {
          if (!request.path.startsWith('/props')) {
            if (options.failTitleRead) return Promise.reject(new Error('ECONNRESET'))
            return Promise.resolve({
              status: options.titleRead?.status ?? 200,
              body: options.titleRead?.body ?? { hash: 'x', found: false, title: '' },
            })
          }
          return Promise.resolve({ status: options.propsStatus ?? 200, body: options.propsBody ?? CAPABLE_PROPS })
        }
        const status = options.controlStatusFor?.(request.body) ?? options.controlStatus ?? 200
        return Promise.resolve({ status, body: { status: 'ok' } })
      },
    },
  })
  return {
    sent,
    sync,
    logs,
    setNow: (value: number) => {
      clock = value
    },
  }
}

function posts(sent: ConversationCacheRequest[]): ConversationCacheRequest[] {
  return sent.filter((request) => request.method === 'POST')
}

describe('conversation cache rename sync', () => {
  it('labels the cache by the session id hash, on the route the server named', async () => {
    const { sent, sync } = harness()
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')

    const [probe] = sent
    expect(probe).toMatchObject({ origin: 'http://127.0.0.1:8080', path: '/props', method: 'GET', apiKey: 'local-key' })
    expect(posts(sent)).toHaveLength(1)
    expect(posts(sent)[0]).toMatchObject({
      origin: 'http://127.0.0.1:8080',
      path: '/api/conversation-name',
      body: { hash: expectedHash(SESSION), name: 'Renamed chat' },
    })
  })

  it('stays silent on the first sighting and while the title is unchanged', async () => {
    const { sent, sync } = harness()
    await sync.syncSessionName(SESSION, 'Restored chat')
    await sync.syncSessionName(SESSION, 'Restored chat')
    await sync.syncSessionName(OTHER, 'Another chat')
    expect(sent).toEqual([])
  })

  it('posts a committed title change even when the rename is the first observed event', async () => {
    const { sent, sync } = harness()
    await sync.syncSessionName(SESSION, 'Generated title', undefined, 'Untitled')
    await sync.syncSessionName(SESSION, 'Generated title', undefined, 'Untitled')
    expect(posts(sent)).toHaveLength(1)
    expect(posts(sent)[0]).toMatchObject({
      path: '/api/conversation-name',
      body: { hash: expectedHash(SESSION), name: 'Generated title' },
    })
  })

  it('posts generated and manual title changes in RAM-only mode without enabling cache lookup or deletion', async () => {
    const { sent, sync } = harness({
      propsBody: {
        capabilities: {
          conversation_cache: {
            ...LOOKUP_PROPS.capabilities.conversation_cache,
            supported: false,
            mode: 'ram',
            naming: true,
            deletion: false,
          },
        },
      },
    })
    await sync.syncSessionName(SESSION, 'Untitled')
    expect(await sync.lookupSessionName(SESSION)).toEqual({ status: 'unavailable' })
    await sync.syncSessionName(SESSION, 'Generated lion story')
    await sync.syncSessionName(SESSION, 'My lion story')
    await sync.syncSessionName(SESSION, 'My lion story')
    expect(sent.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/props'],
      ['POST', '/api/conversation-name'],
      ['POST', '/api/conversation-name'],
    ])
    expect(posts(sent).map(({ body }) => body)).toEqual([
      { hash: expectedHash(SESSION), name: 'Generated lion story' },
      { hash: expectedHash(SESSION), name: 'My lion story' },
    ])
  })

  it('uses the parameters this server advertised instead of assumed names', async () => {
    const { sent, sync } = harness({
      propsBody: {
        capabilities: {
          conversation_cache: {
            supported: true,
            naming: true,
            deletion: false,
            set_name: {
              endpoint: '/v1/labels',
              method: 'POST',
              hash_parameter: 'cache_key',
              name_parameter: 'label',
            },
          },
        },
      },
    })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(posts(sent)[0]).toMatchObject({
      path: '/v1/labels',
      body: { cache_key: expectedHash(SESSION), label: 'two' },
    })
  })

  it('sends nothing when the server does not advertise naming', async () => {
    const { sent, sync } = harness({
      propsBody: { capabilities: { conversation_cache: { supported: true, naming: false } } },
    })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(sent.map((request) => request.path)).toEqual(['/props'])
  })

  it('sends nothing to an engine that has no conversation cache at all', async () => {
    const { sent, sync } = harness({ propsBody: { model_alias: 'gpt-oss' } })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(sent.map((request) => request.path)).toEqual(['/props'])
  })

  it('never asks a public API host for /props', async () => {
    const { sent, sync } = harness({ apiHost: 'https://api.vendor.test/v1' })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(sent).toEqual([])
  })

  it('asks a public host only when its model record already reports a cache', async () => {
    const { sent, sync } = harness({
      apiHost: 'https://engine.vendor.test/v1',
      conversationCache: { supported: true },
    })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(sent[0]).toMatchObject({ origin: 'https://engine.vendor.test', path: '/props' })
    expect(posts(sent)[0]).toMatchObject({ path: '/api/conversation-name' })
  })

  it('probes each engine root once while its answer is fresh', async () => {
    const { sent, sync, setNow } = harness()
    await sync.syncSessionName(SESSION, 'one', { id: SESSION, name: 'one' })
    await sync.syncSessionName(OTHER, 'first')
    await sync.syncSessionName(OTHER, 'second')
    expect(sent.filter((request) => request.path === '/props')).toHaveLength(1)

    setNow(2_000_000) // past propsTtlMs
    await sync.syncSessionName(OTHER, 'third')
    expect(sent.filter((request) => request.path === '/props')).toHaveLength(2)
  })
})

describe('conversation cache deletion', () => {
  it("deletes every chat's entries by its session id hash", async () => {
    const { sent, sync } = harness()
    await sync.captureDeletedSessions([SESSION, OTHER])
    // let the detached control calls settle
    await settle()

    expect(sent.filter((request) => request.path === '/props')).toHaveLength(1)
    const deletes = posts(sent).filter((request) => request.path === '/api/cache-delete')
    expect(deletes.map((request) => request.body?.hash)).toEqual([expectedHash(SESSION), expectedHash(OTHER)])
    // the persisted label rides the same key: an empty name clears it
    const clears = posts(sent).filter((request) => request.path === '/api/conversation-name')
    expect(clears.map((request) => request.body)).toEqual([
      { hash: expectedHash(SESSION), name: '' },
      { hash: expectedHash(OTHER), name: '' },
    ])
  })

  it('drops only what the server allows: no deletion route, no cache-delete call', async () => {
    const { sent, sync } = harness({
      propsBody: {
        capabilities: {
          conversation_cache: {
            supported: true,
            naming: true,
            deletion: false,
            set_name: { endpoint: '/api/conversation-name', hash_parameter: 'hash', name_parameter: 'name' },
          },
        },
      },
    })
    await sync.captureDeletedSessions([SESSION])
    await settle()
    expect(posts(sent).map((request) => request.path)).toEqual(['/api/conversation-name'])
  })

  it('forgets a deleted chat, so its title is not carried over', async () => {
    const { sent, sync } = harness()
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    await sync.captureDeletedSessions([SESSION])
    await settle()
    await sync.syncSessionName(SESSION, 'three')
    expect(posts(sent).filter((request) => request.path === '/api/conversation-name')).toHaveLength(2)
  })
})

describe('conversation cache pill addressing', () => {
  it('sends the session id itself when the route advertises pill addressing', async () => {
    const { sent, sync } = harness({ propsBody: PILL_PROPS })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    await settle()
    expect(posts(sent)).toHaveLength(1)
    expect(posts(sent)[0]).toMatchObject({
      path: '/api/conversation-name',
      body: { hash: SESSION, name: 'Renamed chat' },
    })
  })

  it('deletes by the session id itself, which covers every entry of the conversation', async () => {
    const { sent, sync } = harness({ propsBody: PILL_PROPS })
    await sync.captureDeletedSessions([SESSION])
    await settle()
    expect(posts(sent).map((request) => request.body?.hash)).toEqual([SESSION, SESSION])
  })

  it('falls back to the hash when the engine holds no entry for that pill', async () => {
    // An idle-unloaded engine resolves a pill only against resident entries, while
    // a full hash is accepted regardless: that is how a rename survives an unload.
    const { sent, logs, sync } = harness({
      propsBody: PILL_PROPS,
      controlStatusFor: (body) => (body?.hash === SESSION ? 404 : 200),
    })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    await settle()
    expect(posts(sent).map((request) => request.body?.hash)).toEqual([SESSION, expectedHash(SESSION)])
    // the expected miss costs no warning
    expect(logs).toEqual([])
  })

  it('falls back to the hash for an id longer than the advertised pill limit', async () => {
    const { sent, sync } = harness({ propsBody: PILL_PROPS })
    await sync.syncSessionName(LEGACY, 'First title')
    await sync.syncSessionName(LEGACY, 'Renamed chat')
    await settle()
    expect(posts(sent).map((request) => request.body?.hash)).toEqual([expectedHash(LEGACY)])
  })

  it('does not retry a refusal the hash cannot answer', async () => {
    const { sent, logs, sync } = harness({ propsBody: PILL_PROPS, controlStatus: 403 })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    await settle()
    expect(posts(sent)).toHaveLength(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ message: 'Conversation cache refused a control request', context: { status: 403 } })
  })

  it('reports a pill-only refusal once, with no hash retry', async () => {
    const { sent, logs, sync } = harness({
      propsBody: {
        capabilities: {
          conversation_cache: {
            supported: true,
            naming: true,
            set_name: {
              endpoint: '/api/conversation-name',
              hash_parameter: 'hash',
              name_parameter: 'name',
              formats: ['cache_pill_id'],
            },
          },
        },
      },
      controlStatus: 404,
    })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    await settle()
    expect(posts(sent)).toHaveLength(1)
    expect(posts(sent)[0].body?.hash).toBe(SESSION)
    expect(logs).toHaveLength(1)
  })

  it('sends only the hash when the route states a hash format and no pill', async () => {
    const { sent, sync } = harness({
      propsBody: {
        capabilities: {
          conversation_cache: {
            supported: true,
            naming: true,
            set_name: {
              endpoint: '/api/conversation-name',
              hash_parameter: 'hash',
              name_parameter: 'name',
              formats: ['lowercase_sha256_hex'],
            },
          },
        },
      },
    })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    await settle()
    expect(posts(sent).map((request) => request.body?.hash)).toEqual([expectedHash(SESSION)])
  })
})

describe('failures never reach the chat', () => {
  it('swallows an unreachable engine and retries the capability read later', async () => {
    const { sent, logs, setNow, sync } = harness({ failTransport: true })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(sent).toHaveLength(1)
    expect(logs).toEqual([])

    setNow(2_000_000)
    await sync.syncSessionName(SESSION, 'three')
    expect(sent).toHaveLength(2)
  })

  it('swallows a refused control call and logs it', async () => {
    const { logs, sync } = harness({ controlStatus: 403 })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ message: 'Conversation cache refused a control request', context: { status: 403 } })
  })

  it('swallows a control transport failure', async () => {
    const logs: { message: string; context?: Record<string, unknown> }[] = []
    const sync = createConversationCacheSync({
      getSettings: () => settingsFor('http://127.0.0.1:8080/v1'),
      getSessionSettings: () => Promise.reject(new Error('session row is already gone')),
      platformType: 'desktop',
      log: (message, context) => logs.push({ message, context }),
      transport: { request: () => Promise.resolve({ status: 200, body: CAPABLE_PROPS }) },
    })
    await sync.syncSessionName(SESSION, 'one')
    await sync.syncSessionName(SESSION, 'two')
    await sync.captureDeletedSessions([SESSION])
    expect(logs).toEqual([])
  })
})

describe('conversation cache stored-title lookup', () => {
  it('reads the stored title on the advertised route, keyed by the derived hash', async () => {
    const { sent, sync } = harness({
      propsBody: LOOKUP_PROPS,
      titleRead: { body: { hash: expectedHash(SESSION), found: true, title: '  Saved Trip Plan  ' } },
    })

    await expect(sync.lookupSessionName(SESSION)).resolves.toEqual({
      status: 'resolved',
      title: 'Saved Trip Plan',
    })

    // one capability read, then exactly the title read - no control POSTs
    expect(sent.map((request) => `${request.method} ${request.path}`)).toEqual([
      'GET /props',
      `GET /api/prompt-title?hash=${expectedHash(SESSION)}`,
    ])
  })

  it('reuses the cached capability answer across lookups', async () => {
    const { sent, sync } = harness({
      propsBody: LOOKUP_PROPS,
      titleRead: { body: { found: true, title: 'Saved Trip Plan' } },
    })

    await sync.lookupSessionName(SESSION)
    await sync.lookupSessionName(OTHER)

    expect(sent.filter((request) => request.path === '/props')).toHaveLength(1)
    expect(sent.filter((request) => !request.path.startsWith('/props'))).toHaveLength(2)
  })

  it('does not POST an engine title back when the same title is committed locally', async () => {
    const { sent, sync } = harness({
      propsBody: LOOKUP_PROPS,
      titleRead: { body: { found: true, title: 'A Story About a Lion' } },
    })
    await sync.syncSessionName(SESSION, 'Untitled')
    await sync.lookupSessionName(SESSION)
    await sync.syncSessionName(SESSION, 'A Story About a Lion')
    expect(sent.map((request) => request.method)).toEqual(['GET', 'GET'])
  })

  it('sends nothing but /props when the server does not advertise a title read', async () => {
    const { sent, sync } = harness()

    await expect(sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'unavailable' })

    expect(sent.map((request) => request.path)).toEqual(['/props'])
  })

  it('answers pending when the conversation has no title yet, and on a busy engine', async () => {
    // The engine knows the conversation (the full hash resolves) but stores no
    // title: found:false is "not yet" - the turn producing it may still run.
    const empty = harness({ propsBody: LOOKUP_PROPS, titleRead: { body: { found: false, title: '' } } })
    await expect(empty.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })

    const draining = harness({ propsBody: LOOKUP_PROPS, titleRead: { status: 503, body: { error: 'draining' } } })
    await expect(draining.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })

    const failed = harness({ propsBody: LOOKUP_PROPS, titleRead: { status: 500, body: { error: 'boom' } } })
    await expect(failed.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })

    // A pill the engine does not know yet is also "not yet", not "never".
    const unknown = harness({ propsBody: LOOKUP_PROPS, titleRead: { status: 404, body: { error: 'nope' } } })
    await expect(unknown.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })

    const malformed = harness({ propsBody: LOOKUP_PROPS, titleRead: { body: 'not the answer' } })
    await expect(malformed.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })
  })

  it('answers unavailable on a refusal about the request itself', async () => {
    const refused = harness({ propsBody: LOOKUP_PROPS, titleRead: { status: 400, body: { error: 'bad key' } } })
    await expect(refused.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'unavailable' })

    const forbidden = harness({ propsBody: LOOKUP_PROPS, titleRead: { status: 403, body: { error: 'no' } } })
    await expect(forbidden.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'unavailable' })
  })

  it('answers pending when the title read never lands, and unavailable when the engine is gone', async () => {
    // The capability read answered but the title read itself never did: the engine
    // may be busy finishing the turn, so this stays worth another bounded read.
    const dropped = harness({ propsBody: LOOKUP_PROPS, failTitleRead: true })
    await expect(dropped.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'pending' })

    // A whole-engine transport failure means no capability answer at all: nothing
    // to wait for, and no request beyond the probe is ever sent.
    const gone = harness({ failTransport: true })
    await expect(gone.sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'unavailable' })
  })

  it('sends the id itself when the title read advertises pill addressing', async () => {
    const { sent, sync } = harness({
      propsBody: {
        ...LOOKUP_PROPS,
        capabilities: {
          conversation_cache: {
            ...LOOKUP_PROPS.capabilities.conversation_cache,
            get: {
              endpoint: '/api/prompt-title',
              method: 'GET',
              parameter: 'hash',
              formats: ['lowercase_sha256_hex', 'cache_pill_id'],
              pill_id_max_length: 8,
            },
          },
        },
      },
      titleRead: { body: { found: true, title: 'Saved Trip Plan' } },
    })

    await expect(sync.lookupSessionName(SESSION)).resolves.toEqual({
      status: 'resolved',
      title: 'Saved Trip Plan',
    })
    expect(sent[1]).toMatchObject({ path: `/api/prompt-title?hash=${SESSION}` })
    // an id past the pill limit still rides the derived hash
    const legacy = harness({
      propsBody: {
        ...LOOKUP_PROPS,
        capabilities: {
          conversation_cache: {
            ...LOOKUP_PROPS.capabilities.conversation_cache,
            get: {
              endpoint: '/api/prompt-title',
              method: 'GET',
              parameter: 'hash',
              formats: ['lowercase_sha256_hex', 'cache_pill_id'],
              pill_id_max_length: 8,
            },
          },
        },
      },
      titleRead: { body: { found: true, title: 'Saved Trip Plan' } },
    })
    await legacy.sync.lookupSessionName(LEGACY)
    expect(legacy.sent[1]).toMatchObject({ path: `/api/prompt-title?hash=${expectedHash(LEGACY)}` })
  })

  it('never asks a public API host that does not report a cache', async () => {
    const { sent, sync } = harness({
      apiHost: 'https://api.vendor.test/v1',
      propsBody: LOOKUP_PROPS,
      titleRead: { body: { found: true, title: 'Saved Trip Plan' } },
    })

    await expect(sync.lookupSessionName(SESSION)).resolves.toEqual({ status: 'unavailable' })
    expect(sent).toEqual([])
  })
})

describe('run-scoped conversation deletion', () => {
  it('posts the exact run key to the advertised delete route, never derived', async () => {
    const { sent, sync } = harness()
    await sync.deleteRunConversation(SESSION, 'ejk3x9q2')
    await settle()

    expect(sent[0]).toMatchObject({ path: '/props', method: 'GET' })
    expect(posts(sent)).toHaveLength(1)
    expect(posts(sent)[0]).toMatchObject({
      path: '/api/cache-delete',
      body: { hash: 'ejk3x9q2' },
    })
    // No hash form of the label rides along: an 8-character label IS its own
    // canonical engine id, so a derived hash addresses nothing and would only
    // poison the engine's exclusion list.
    expect(JSON.stringify(posts(sent))).not.toContain(expectedHash('ejk3x9q2'))
  })

  it('never derives from the owning session id: the session only names the engine root', async () => {
    const { sent, sync } = harness()
    await sync.deleteRunConversation(SESSION, 'ejk3x9q2')
    await settle()
    const body = JSON.stringify(posts(sent)[0]?.body)
    expect(body).not.toContain(expectedHash(SESSION))
    expect(body).toContain('ejk3x9q2')
  })

  it('skips silently when the server advertises no deletion, and on an empty key', async () => {
    const noDelete = harness({
      propsBody: {
        capabilities: { conversation_cache: { supported: true, mode: 'hybrid', deletion: false, naming: false } },
      },
    })
    await noDelete.sync.deleteRunConversation(SESSION, 'ejk3x9q2')
    await settle()
    expect(posts(noDelete.sent)).toHaveLength(0)

    const { sent, sync } = harness()
    await sync.deleteRunConversation(SESSION, '   ')
    await settle()
    expect(sent).toEqual([])
  })

  it('never rejects when the engine is unreachable', async () => {
    const { sync } = harness({ failTransport: true })
    await expect(sync.deleteRunConversation(SESSION, 'ejk3x9q2')).resolves.toBeUndefined()
  })
})

describe('servesLocalEngine', () => {
  it.each([
    ['http://127.0.0.1:8080', true],
    ['http://localhost:8080', true],
    ['http://[::1]:8080', true],
    ['http://grace.taild24e16.ts.net:8080', false],
    ['http://100.94.23.11:8080', true],
    ['http://192.168.1.40:8080', true],
    ['http://172.16.0.9:8080', true],
    ['http://172.15.0.9:8080', false],
    ['http://10.0.0.5:8080', true],
    ['http://strata.local:8080', true],
    ['http://api.openai.com', false],
    ['not a url', false],
  ])('%s -> %s', (origin, expected) => {
    expect(servesLocalEngine(origin)).toBe(expected)
  })
})
