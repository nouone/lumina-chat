// The transport adapter's contract, and the regression it fixes: a Lamina refusal
// must arrive at cache-sync.ts as a status, because the pill -> hash fallback is
// decided from the status (400/404/409 = "this key did not resolve").
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError } from '@shared/models/errors'
import type { Settings } from '@shared/types'
import { ModelProviderType } from '@shared/types'
import { createConversationCacheSync, type ConversationCacheRequest } from './cache-sync'
import { type ApiRequestLike, createApiRequestTransport } from './transport'

const SESSION = '803b10c6'
const CUSTOM_ID = 'custom-provider-8eff60a5'

/** The capabilities a live Lamina answers today: both routes take a pill or a hash. */
const PILL_PROPS = {
  capabilities: {
    conversation_cache: {
      supported: true,
      mode: 'hybrid',
      naming: true,
      deletion: true,
      delete: {
        endpoint: '/api/cache-delete',
        method: 'POST',
        parameter: 'hash',
        formats: ['lowercase_sha256_hex', 'cache_pill_id'],
        pill_id_max_length: 8,
      },
      set_name: {
        endpoint: '/api/conversation-name',
        method: 'POST',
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('conversation cache transport', () => {
  it('resolves a refusal that apiRequest raised as an ApiError, keeping status and body', async () => {
    const request: ApiRequestLike = {
      get: async () => jsonResponse(200, PILL_PROPS),
      post: async () => {
        throw new ApiError('Status Code 404', '{"error":{"message":"no such conversation"}}', 404)
      },
    }
    const transport = createApiRequestTransport(request)
    const response = await transport.request({
      origin: 'http://localhost:8080',
      path: '/api/conversation-name',
      method: 'POST',
      body: { hash: SESSION, name: 'Renamed' },
      timeoutMs: 5000,
    })
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: { message: 'no such conversation' } })
  })

  it('still rejects a genuine transport failure', async () => {
    const request: ApiRequestLike = {
      get: async () => {
        throw new NetworkError('ECONNREFUSED', 'http://localhost:8080')
      },
      post: async () => jsonResponse(200, { status: 'ok' }),
    }
    const transport = createApiRequestTransport(request)
    await expect(
      transport.request({ origin: 'http://localhost:8080', path: '/props', method: 'GET', timeoutMs: 5000 })
    ).rejects.toThrow(NetworkError)
  })

  it("converts a refusal from any bundle's copy of the error class", async () => {
    // The renderer and main process each bundle their own ApiError, so the status
    // is read structurally rather than by instanceof.
    const foreign = new Error('Status Code 409')
    Object.assign(foreign, { statusCode: 409, responseBody: '{"error":{"message":"ambiguous pill"}}' })
    const request: ApiRequestLike = {
      get: async () => jsonResponse(200, PILL_PROPS),
      post: async () => {
        throw foreign
      },
    }
    const response = await createApiRequestTransport(request).request({
      origin: 'http://localhost:8080',
      path: '/api/cache-delete',
      method: 'POST',
      body: { hash: SESSION },
      timeoutMs: 5000,
    })
    expect(response.status).toBe(409)
    expect(response.body).toEqual({ error: { message: 'ambiguous pill' } })
  })

  it('rejects an ApiError that carries no status, rather than inventing one', async () => {
    const request: ApiRequestLike = {
      get: async () => {
        throw new ApiError('Status Code unknown')
      },
      post: async () => jsonResponse(200, { status: 'ok' }),
    }
    const transport = createApiRequestTransport(request)
    await expect(
      transport.request({ origin: 'http://localhost:8080', path: '/props', method: 'GET', timeoutMs: 5000 })
    ).rejects.toThrow(ApiError)
  })

  it('parses a 2xx body and keeps the raw text for a non-JSON answer', async () => {
    const request: ApiRequestLike = {
      get: async () => new Response('<html>gateway</html>', { status: 502 }),
      post: async () => jsonResponse(200, { status: 'ok' }),
    }
    const events: { event: string; context: Record<string, unknown> }[] = []
    const transport = createApiRequestTransport(request, (event, context) => events.push({ event, context }))
    const response = await transport.request({
      origin: 'http://localhost:8080',
      path: '/props',
      method: 'GET',
      timeoutMs: 5000,
    })
    expect(response.status).toBe(502)
    expect(response.body).toBeUndefined()
    expect(events.map((entry) => entry.event)).toEqual(['outgoing', 'answered'])
    expect(events[1].context).toMatchObject({ status: 502, text: '<html>gateway</html>' })
  })

  it('sends the main-process request path with no Origin header of its own', async () => {
    const seen: { url: string; headers: Record<string, string>; body: string }[] = []
    const request: ApiRequestLike = {
      get: async () => jsonResponse(200, PILL_PROPS),
      post: async (url, headers, body) => {
        seen.push({ url, headers, body })
        return jsonResponse(200, { status: 'ok' })
      },
    }
    const transport = createApiRequestTransport(request)
    await transport.request({
      origin: 'http://localhost:8080',
      path: '/api/cache-delete',
      method: 'POST',
      body: { hash: SESSION },
      apiKey: 'local-key',
      timeoutMs: 5000,
    })
    expect(seen[0].url).toBe('http://localhost:8080/api/cache-delete')
    expect(seen[0].headers).toMatchObject({ Authorization: 'Bearer local-key', 'Content-Type': 'application/json' })
    expect(JSON.parse(seen[0].body)).toEqual({ hash: SESSION })
  })
})

describe('rename reaches the hash fallback through the real transport shape', () => {
  function settings(): Settings {
    return {
      providers: {
        [CUSTOM_ID]: {
          apiHost: 'http://localhost:8080/v1',
          models: [{ modelId: 'AnyModel', conversationCache: { supported: true } }],
        },
      },
      customProviders: [{ id: CUSTOM_ID, name: 'Lamina Any', type: ModelProviderType.OpenAI, isCustom: true }],
    } as unknown as Settings
  }

  /** Mirrors src/renderer/utils/request.ts doRequest(): every non-2xx throws ApiError. */
  function apiRequestLike(statusFor: (body: Record<string, string> | undefined) => number): ApiRequestLike {
    const call = async (body: Record<string, string> | undefined) => {
      const status = statusFor(body)
      if (status >= 400) throw new ApiError(`Status Code ${status}`, '{"error":{"message":"refused"}}', status)
      return jsonResponse(status, { status: 'ok' })
    }
    return {
      get: async () => jsonResponse(200, PILL_PROPS),
      post: async (_url, _headers, body) => call(body ? (JSON.parse(body as string) as Record<string, string>) : undefined),
    }
  }

  it('addresses an idle-unloaded chat by its derived hash after the pill is refused', async () => {
    const sent: ConversationCacheRequest[] = []
    const sync = createConversationCacheSync({
      getSettings: settings,
      getSessionSettings: async () => ({ provider: CUSTOM_ID, modelId: 'AnyModel' }),
      platformType: 'desktop',
      transport: {
        async request(req) {
          sent.push(req)
          const response = await createApiRequestTransport(apiRequestLike((body) =>
            body?.hash === SESSION ? 404 : 200
          )).request(req)
          return response
        },
      },
    })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    expect(sent.filter((req) => req.method === 'POST').map((req) => req.body?.hash)).toEqual([
      SESSION,
      expectedHash(SESSION),
    ])
  })

  it('deletes an idle-unloaded chat through the hash after the pill is refused', async () => {
    const sent: ConversationCacheRequest[] = []
    const sync = createConversationCacheSync({
      getSettings: settings,
      getSessionSettings: async () => ({ provider: CUSTOM_ID, modelId: 'AnyModel' }),
      platformType: 'desktop',
      transport: {
        async request(req) {
          sent.push(req)
          return createApiRequestTransport(apiRequestLike((body) => (body?.hash === SESSION ? 404 : 200))).request(req)
        },
      },
    })
    await sync.captureDeletedSessions([SESSION])
    // drop() runs detached, and its two routes are awaited in sequence.
    for (let index = 0; index < 8; index++) await new Promise((resolve) => setImmediate(resolve))
    expect(sent.filter((req) => req.method === 'POST').map((req) => `${req.path} ${req.body?.hash}`)).toEqual([
      `/api/cache-delete ${SESSION}`,
      `/api/cache-delete ${expectedHash(SESSION)}`,
      `/api/conversation-name ${SESSION}`,
      `/api/conversation-name ${expectedHash(SESSION)}`,
    ])
  })

  it('reports a refusal the hash cannot answer, once', async () => {
    const logs: unknown[] = []
    const warn = vi.fn((message: string, context?: Record<string, unknown>) => logs.push({ message, context }))
    const sync = createConversationCacheSync({
      getSettings: settings,
      getSessionSettings: async () => ({ provider: CUSTOM_ID, modelId: 'AnyModel' }),
      platformType: 'desktop',
      log: warn,
      transport: createApiRequestTransport(apiRequestLike(() => 403)),
    })
    await sync.syncSessionName(SESSION, 'First title')
    await sync.syncSessionName(SESSION, 'Renamed chat')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ message: 'Conversation cache refused a control request', context: { status: 403 } })
  })
})
