// Pins the three rules the cache control calls rest on: the routes come from the
// server's answer only, a route's accepted identity forms are read from its
// advertised `formats`, and the hash is SHA-256 over "client:" + the session id
// (the recipe /props advertises) for the servers that take nothing else. The props
// fixture is the body a live Lamina returned from GET /props on 2026-12-03.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CONVERSATION_CACHE_IDENTITY_PREFIX,
  conversationCacheHash,
  parseConversationCacheRoutes,
} from './conversation-cache'

const LIVE_CAPABILITIES = {
  conversation_cache: {
    supported: true,
    mode: 'hybrid',
    deletion: true,
    naming: true,
    identity: {
      parameter: 'lamina_conversation_id',
      location: 'json_body',
      endpoints: ['/v1/chat/completions', '/v1/messages', '/v1/responses'],
      type: 'string',
      format: 'non_empty',
      example: '<compact:session_id>',
      hash: {
        algorithm: 'sha256',
        encoding: 'lowercase_hex',
        input_encoding: 'utf-8',
        prefix: 'client:',
        overridden_by: 'client_metadata.x-codex-turn-metadata.thread_id',
      },
    },
    delete: {
      endpoint: '/api/cache-delete',
      method: 'POST',
      parameter: 'hash',
      location: 'json_body',
      format: 'lowercase_sha256_hex',
      full_hash_addresses: 'one cache entry',
      pill_id_addresses: 'the conversation it names, and every entry of it this server holds',
      formats: ['lowercase_sha256_hex', 'cache_pill_id'],
      pill_id_max_length: 8,
      pill_id_matches: ['gpu_sessions', 'ram_park', 'disk_tier', 'identity_links'],
      errors: { malformed: 400, unknown_pill_id: 404, ambiguous_pill_id: 409 },
    },
    set_name: {
      endpoint: '/api/conversation-name',
      method: 'POST',
      location: 'json_body',
      hash_parameter: 'hash',
      name_parameter: 'name',
      name_key: 'conversation_hash',
      full_hash_addresses: 'one cache entry',
      pill_id_addresses: 'the conversation it names, and every entry of it this server holds',
      formats: ['lowercase_sha256_hex', 'cache_pill_id'],
      pill_id_max_length: 8,
      pill_id_matches: ['gpu_sessions', 'ram_park', 'disk_tier', 'identity_links'],
      errors: { malformed: 400, unknown_pill_id: 404, ambiguous_pill_id: 409 },
    },
  },
}

const PILL_AND_HASH = { fullHash: true, pillId: true, pillIdMaxLength: 8 }
const HASH_ONLY = { fullHash: true, pillId: false, pillIdMaxLength: undefined }

function propsWith(conversationCache: unknown) {
  return { model_alias: 'qwen3.8-flash-next-iq3_s', capabilities: { conversation_cache: conversationCache } }
}

describe('conversation cache key', () => {
  it('hashes "client:" plus the session id as lowercase hex, exactly as the engine does', async () => {
    for (const sessionId of ['7f3a9c21', 'a1b2c3d4e5f6', 'with space', 'über']) {
      const expected = createHash('sha256')
        .update(`${CONVERSATION_CACHE_IDENTITY_PREFIX}${sessionId}`, 'utf8')
        .digest('hex')
      expect(await conversationCacheHash(sessionId)).toBe(expected)
    }
  })

  it('is 64 lowercase hex characters, so the server accepts it as a full hash', async () => {
    const hash = await conversationCacheHash('7f3a9c21')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('sends nothing without an id, rather than a hash of an empty key', async () => {
    expect(await conversationCacheHash(undefined)).toBeUndefined()
    expect(await conversationCacheHash('')).toBeUndefined()
    expect(await conversationCacheHash('   ')).toBeUndefined()
  })
})

describe('conversation cache capability parsing', () => {
  it('reads the advertised routes and parameters from a live /props body', () => {
    expect(parseConversationCacheRoutes({ capabilities: LIVE_CAPABILITIES })).toEqual({
      supported: true,
      mode: 'hybrid',
      naming: true,
      deletion: true,
      setName: {
        path: '/api/conversation-name',
        hashParameter: 'hash',
        nameParameter: 'name',
        formats: PILL_AND_HASH,
      },
      delete: { path: '/api/cache-delete', hashParameter: 'hash', formats: PILL_AND_HASH },
    })
  })

  it('takes a route that states no formats as hash-only, never as a pill', () => {
    const bare = parseConversationCacheRoutes(
      propsWith({
        supported: true,
        naming: true,
        deletion: true,
        set_name: { endpoint: '/api/conversation-name', hash_parameter: 'hash', name_parameter: 'name' },
        delete: { endpoint: '/api/cache-delete', parameter: 'hash' },
      })
    )
    expect(bare).toMatchObject({
      setName: { formats: HASH_ONLY },
      delete: { formats: HASH_ONLY },
    })
  })

  it('reads a pill capability that states no length limit, and ignores a malformed one', () => {
    const routes = (formats: unknown, limit: unknown) =>
      parseConversationCacheRoutes(
        propsWith({
          supported: true,
          naming: true,
          set_name: {
            endpoint: '/api/conversation-name',
            hash_parameter: 'hash',
            name_parameter: 'name',
            formats,
            pill_id_max_length: limit,
          },
        })
      )?.setName?.formats
    expect(routes(['cache_pill_id'], undefined)).toEqual({ fullHash: false, pillId: true, pillIdMaxLength: undefined })
    expect(routes(['lowercase_sha256_hex', 'cache_pill_id'], '8')).toMatchObject({ pillIdMaxLength: 8 })
    expect(routes(['lowercase_sha256_hex', 'cache_pill_id'], 0)).toMatchObject({ pillIdMaxLength: undefined })
    expect(routes(['lowercase_sha256_hex', 'cache_pill_id'], 'eight')).toMatchObject({ pillIdMaxLength: undefined })
    // a format string alone still names the hash, and nothing else
    expect(routes(undefined, undefined)).toEqual(HASH_ONLY)
  })

  it('is undefined when the server says nothing about a conversation cache', () => {
    expect(parseConversationCacheRoutes({ model_alias: 'gpt' })).toBeUndefined()
    expect(parseConversationCacheRoutes(undefined)).toBeUndefined()
    expect(parseConversationCacheRoutes('not json')).toBeUndefined()
  })

  it('reports an unsupported cache without inventing routes', () => {
    expect(parseConversationCacheRoutes(propsWith({ supported: false }))).toEqual({
      supported: false,
      naming: false,
      deletion: false,
    })
  })

  it('keeps a capability off when its route is missing, malformed or not a POST', () => {
    const base = LIVE_CAPABILITIES.conversation_cache
    const routes = (conversationCache: unknown) => parseConversationCacheRoutes(propsWith(conversationCache))

    // naming advertised, no descriptor to send it to
    expect(routes({ ...base, set_name: undefined })).toMatchObject({ naming: false, deletion: true })
    // a path must be a path: an absolute URL would send chat titles to another host
    expect(
      routes({
        ...base,
        set_name: {
          endpoint: 'https://elsewhere.test/api/conversation-name',
          hash_parameter: 'hash',
          name_parameter: 'name',
        },
      })
    ).toMatchObject({ naming: false })
    expect(
      routes({
        ...base,
        set_name: { endpoint: '//elsewhere.test/api', hash_parameter: 'hash', name_parameter: 'name' },
      })
    ).toMatchObject({
      naming: false,
    })
    // one parameter name for both values cannot carry both
    expect(
      routes({ ...base, set_name: { endpoint: '/api/conversation-name', hash_parameter: 'x', name_parameter: 'x' } })
    ).toMatchObject({
      naming: false,
    })
    expect(routes({ ...base, set_name: { ...base.set_name, method: 'GET' } })).toMatchObject({ naming: false })
    expect(
      routes({ ...base, delete: { ...base.delete, endpoint: 'http://elsewhere.test/api/cache-delete' } })
    ).toMatchObject({
      deletion: false,
    })
    expect(routes({ ...base, delete: { ...base.delete, method: 'PUT' } })).toMatchObject({ deletion: false })
  })

  it('reads the advertised stored-title read and keeps it hash-only by default', () => {
    const routes = parseConversationCacheRoutes(
      propsWith({
        supported: true,
        naming: true,
        get: { endpoint: '/api/prompt-title', method: 'GET', parameter: 'hash' },
      })
    )
    expect(routes?.lookup).toEqual({
      path: '/api/prompt-title',
      parameter: 'hash',
      formats: HASH_ONLY,
    })
    // naming stays independent of the read: a server may store titles without
    // advertising a set_name descriptor.
    expect(routes).toMatchObject({ naming: false, deletion: false })
  })

  it('rejects a title read that is not a GET to a local path with a parameter', () => {
    const routes = (get: unknown) =>
      parseConversationCacheRoutes(propsWith({ supported: true, naming: true, get }))?.lookup
    expect(routes({ endpoint: '/api/prompt-title', method: 'POST', parameter: 'hash' })).toBeUndefined()
    expect(routes({ endpoint: 'https://elsewhere.test/api/prompt-title', parameter: 'hash' })).toBeUndefined()
    expect(routes({ endpoint: '/api/prompt-title' })).toBeUndefined()
    expect(routes({ endpoint: '/api/prompt-title', parameter: 'two words' })).toBeUndefined()
    // stated formats are honoured, including pill addressing
    expect(
      routes({
        endpoint: '/api/prompt-title',
        parameter: 'hash',
        formats: ['lowercase_sha256_hex', 'cache_pill_id'],
        pill_id_max_length: 8,
      })?.formats
    ).toEqual(PILL_AND_HASH)
  })

  it('treats a flag alone as no capability, and a route with its flag as one', () => {
    const base = LIVE_CAPABILITIES.conversation_cache
    expect(parseConversationCacheRoutes(propsWith({ ...base, naming: false }))).toMatchObject({
      naming: false,
      deletion: true,
      delete: { path: '/api/cache-delete', hashParameter: 'hash' },
    })
    expect(parseConversationCacheRoutes(propsWith({ ...base, deletion: false }))).toMatchObject({
      naming: true,
      deletion: false,
      setName: { path: '/api/conversation-name', hashParameter: 'hash', nameParameter: 'name' },
    })
  })
})
