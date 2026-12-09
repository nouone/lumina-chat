import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatGPTSubscription } from './chatgpt-subscription'
import { protectSubscriptionResponse } from './chatgpt-subscription-stream'

const issuer = 'https://auth.openai.com'
const clientId = 'oaiapp_fixture'
const scope = 'chatgpt.tokens.use.direct'
const tokenEndpoint = issuer + '/api/accounts/oauth/token'
const keysEndpoint = issuer + '/.well-known/jwks.json'
const roots: string[] = []
const fixtureStorage = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value, 'utf8'),
  decrypt: (value: Buffer) => value.toString('utf8'),
}
const neverOpenBrowser = async () => {
  throw new Error('Unexpected browser interaction')
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), 'lumina-subscription-test-'))
  roots.push(path)
  const credential = {
    subject: 'fixture',
    clientId,
    idToken: 'old-id',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: 1,
    refreshAt: 1,
    scopes: [scope],
  }
  await writeFile(join(path, 'credentials'), JSON.stringify(credential))
  return { path, client: new ChatGPTSubscription(path, fixtureStorage, neverOpenBrowser) }
}

function discovery() {
  return Response.json({
    issuer,
    authorization_endpoint: issuer + '/authorize',
    token_endpoint: tokenEndpoint,
    revocation_endpoint: issuer + '/revoke',
    jwks_uri: keysEndpoint,
  })
}

describe('ChatGPT Subscription token rotation', () => {
  it('survives a JWKS outage after rotation and finishes from disk without repeating the grant', async () => {
    const { path, client } = await fixture()
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const base64 = (part: unknown) => Buffer.from(JSON.stringify(part)).toString('base64url')
    const claims = base64({
      iss: issuer,
      aud: clientId,
      sub: 'fixture',
      iat: Date.now() / 1000,
      exp: Date.now() / 1000 + 3600,
    })
    const unsigned = base64({ alg: 'RS256', kid: 'key' }) + '.' + claims
    const jwt =
      unsigned + '.' + sign('RSA-SHA256', new Uint8Array(Buffer.from(unsigned)), privateKey).toString('base64url')
    let grantCalls = 0
    let keyCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('openid-configuration')) return discovery()
        if (url === tokenEndpoint) {
          grantCalls++
          expect(init?.body).toEqual(
            new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: clientId,
              refresh_token: 'old-refresh',
              resource: 'https://api.openai.com/v1',
            })
          )
          return Response.json({
            access_token: 'replacement-access',
            refresh_token: 'replacement-refresh',
            id_token: jwt,
            token_type: 'Bearer',
            expires_in: 3600,
            scope,
          })
        }
        if (url === keysEndpoint) {
          if (++keyCalls === 1) return new Response(null, { status: 503 })
          return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key', use: 'sig' }] })
        }
        expect(url).toBe('https://api.openai.com/v1/models')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer replacement-access')
        return Response.json({ models: [] })
      })
    )
    await expect(client.request('models')).rejects.toThrow('identity keys')
    expect(grantCalls).toBe(1)
    const reopened = new ChatGPTSubscription(path, fixtureStorage, neverOpenBrowser)
    expect(await reopened.status()).toEqual({ connected: true, email: undefined })
    const results = await Promise.all([reopened.request('models'), reopened.request('models')])
    expect(results.every((response) => response.ok)).toBe(true)
    expect(grantCalls).toBe(1)
    const saved = JSON.parse(await readFile(join(path, 'credentials'), 'utf8'))
    expect(saved.refreshToken).toBe('replacement-refresh')
    expect(saved.pendingRefresh).toBeUndefined()
  })

  it.each(['invalid_grant', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])(
    'disconnects on terminal refresh error %s without trying inference',
    async (code) => {
      const { client } = await fixture()
      const request = vi.fn(async (url: string) =>
        url === tokenEndpoint ? Response.json({ error: code }, { status: 400 }) : discovery()
      )
      vi.stubGlobal('fetch', request)
      await expect(client.request('models')).rejects.toThrow('Sign in again')
      expect((await client.status()).connected).toBe(false)
      expect(request).toHaveBeenCalledTimes(2)
    }
  )

  it('keeps the connection during a temporary refresh failure', async () => {
    const { client } = await fixture()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url === tokenEndpoint ? new Response(null, { status: 503 }) : discovery()))
    )
    await expect(client.request('models')).rejects.toThrow('HTTP 503')
    expect((await client.status()).connected).toBe(true)
  })
})

describe('ChatGPT Subscription response boundary', () => {
  it('removes authentication headers, preserves request diagnostics, and replaces raw rate limit errors', async () => {
    const response = await protectSubscriptionResponse(
      new Response(
        JSON.stringify({
          error: { message: 'private internal detail', code: 'subscription_sharing_usage_limit_exceeded' },
        }),
        {
          status: 429,
          headers: {
            'content-type': 'text/html',
            'set-cookie': 'secret',
            authorization: 'secret',
            'x-request-id': 'req_123',
            'retry-after': '20',
          },
        }
      ),
      true
    )
    expect(response.status).toBe(429)
    expect(response.headers.get('authorization')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-request-id')).toBe('req_123')
    expect(response.headers.get('retry-after')).toBe('20')
    expect(response.headers.get('content-type')).toContain('application/json')
    const body = await response.json()
    expect(body.error.code).toBe('subscription_sharing_usage_limit_exceeded')
    expect(body.error.message).not.toContain('private internal detail')
  })

  it('surfaces EOF after a text delta as an interrupted stream', async () => {
    const response = await protectSubscriptionResponse(
      new Response('data: {"type":"response.output_text.delta"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
      true
    )
    await expect(response.text()).rejects.toThrow('ended before completion')
  })

  it('accepts a complete terminal SSE frame split across network chunks', async () => {
    const encode = new TextEncoder()
    const response = await protectSubscriptionResponse(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encode.encode('data: {"type":"response.compl'))
            controller.enqueue(encode.encode('eted"}\r\n\r\n'))
            controller.close()
          },
        })
      ),
      true
    )
    expect(await response.text()).toBe('data: {"type":"response.completed"}\r\n\r\n')
  })
})
