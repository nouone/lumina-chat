// Conversation-cache naming and deletion: the control side of the identity field
// in conversation-id.ts.
//
// A per-conversation prompt cache is keyed by the id the client sends, never by
// the chat's title. Lamina hashes "client:" + lamina_conversation_id with SHA-256
// and uses that hex as the snapshot key (src/server/engine.cpp: conversation_identity()
// -> sampling_keys() -> " chat=<64 lowercase hex>"), so the client that filled the
// cache can rename or drop the very same snapshot from the session id it already
// rides on every request. A title is what changes; the key does not.
//
// The control routes are read from the server rather than assumed. GET /props
// states capabilities.conversation_cache, with a `set_name` and a `delete`
// descriptor naming the endpoint, the method and the parameter names
// (src/server/http_server.cpp: get_props). Whatever the server does not state
// stays absent from the parsed result, so an engine with no conversation cache, or
// an older Lamina without naming, costs no requests at all.

export const CONVERSATION_CACHE_IDENTITY_PREFIX = 'client:'

/**
 * Which identity forms one control route takes, from its advertised `formats`.
 * A `cache_pill_id` is the short ID the Monitor's pill shows, which for a chat
 * that sends `lamina_conversation_id` is that id itself: the engine matches it
 * against each resident entry's label, so the client never has to reproduce the
 * engine's hash. A full hash is accepted by every version that has these routes.
 */
export interface ConversationCacheFormats {
  fullHash: boolean
  pillId: boolean
  /** Longest pill ID accepted; undefined when the server states no limit. */
  pillIdMaxLength?: number
}

export interface ConversationCacheSetName {
  /** Path as advertised, e.g. "/api/conversation-name". */
  path: string
  hashParameter: string
  nameParameter: string
  formats: ConversationCacheFormats
}

export interface ConversationCacheDelete {
  /** Path as advertised, e.g. "/api/cache-delete". */
  path: string
  hashParameter: string
  formats: ConversationCacheFormats
}

/**
 * The stored-title read: GET the advertised path with the conversation key in a
 * query parameter, and the server answers `{ found, title }`. The answer is a
 * title another client (or an earlier run) already stored for this conversation,
 * so a fresh one costs no model request.
 */
export interface ConversationCacheLookup {
  /** Path as advertised, e.g. "/api/prompt-title". */
  path: string
  /** The query parameter the key rides in, e.g. "hash". */
  parameter: string
  formats: ConversationCacheFormats
}

export interface ConversationCacheRoutes {
  supported: boolean
  /** Free-form engine strategy name ("hybrid", "kv-offload", ...). */
  mode?: string
  /** True only when naming is advertised AND a usable set_name descriptor came with it. */
  naming: boolean
  /** True only when deletion is advertised AND a usable delete descriptor came with it. */
  deletion: boolean
  setName?: ConversationCacheSetName
  delete?: ConversationCacheDelete
  /** The stored-title read; present only when the server advertises a usable GET route. */
  lookup?: ConversationCacheLookup
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** A short single-token value from the server: a parameter name, a mode. */
function readToken(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim()
  if (!token || token.length > maxLength || /\s/.test(token) || hasControlCharacter(token)) return undefined
  return token
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * A control endpoint is a path on the server that advertised it, nothing else: a
 * scheme or an authority in the value would let one response send chat titles to
 * another host.
 */
function readPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const path = value.trim()
  if (!path.startsWith('/') || path.startsWith('//') || /[?#\s]/.test(path)) return undefined
  return path
}

const FULL_HASH_FORMAT = 'lowercase_sha256_hex'
const PILL_ID_FORMAT = 'cache_pill_id'

/**
 * The identity forms one route accepts, read from its descriptor. A server that
 * states no formats still takes the full hash - that is what every build of these
 * endpoints has keyed on - so a missing field never invents a pill-ID capability.
 */
function readFormats(descriptor: Record<string, unknown>): ConversationCacheFormats {
  const stated = Array.isArray(descriptor.formats)
    ? descriptor.formats.filter((item): item is string => typeof item === 'string')
    : typeof descriptor.format === 'string'
      ? [descriptor.format]
      : []
  return {
    fullHash: !stated.length || stated.includes(FULL_HASH_FORMAT),
    pillId: stated.includes(PILL_ID_FORMAT),
    pillIdMaxLength: readPositiveInteger(descriptor.pill_id_max_length),
  }
}

/** A positive integer the caller can trust as a length limit; anything else is no limit. */
function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) return Number(value)
  return undefined
}

/** These are POST-only calls; a server advertising another method is not followed. */
function advertisedPost(method: unknown): boolean {
  return method === undefined || (typeof method === 'string' && method.toUpperCase() === 'POST')
}

/** The title read is GET-only; an omitted method reads as GET, any other is not followed. */
function advertisedGet(method: unknown): boolean {
  return method === undefined || (typeof method === 'string' && method.toUpperCase() === 'GET')
}

function readLookup(value: unknown): ConversationCacheLookup | undefined {
  const entry = asRecord(value)
  if (!entry) return undefined
  const path = readPath(entry.endpoint)
  const parameter = readToken(entry.parameter)
  if (!path || !parameter) return undefined
  if (!advertisedGet(entry.method)) return undefined
  return { path, parameter, formats: readFormats(entry) }
}

function readSetName(value: unknown): ConversationCacheSetName | undefined {
  const setName = asRecord(value)
  if (!setName) return undefined
  const path = readPath(setName.endpoint)
  const hashParameter = readToken(setName.hash_parameter)
  const nameParameter = readToken(setName.name_parameter)
  // One parameter name for both values would make the payload ambiguous.
  if (!path || !hashParameter || !nameParameter || hashParameter === nameParameter) return undefined
  if (!advertisedPost(setName.method)) return undefined
  return { path, hashParameter, nameParameter, formats: readFormats(setName) }
}

function readDelete(value: unknown): ConversationCacheDelete | undefined {
  const entry = asRecord(value)
  if (!entry) return undefined
  const path = readPath(entry.endpoint)
  const hashParameter = readToken(entry.parameter)
  if (!path || !hashParameter) return undefined
  if (!advertisedPost(entry.method)) return undefined
  return { path, hashParameter, formats: readFormats(entry) }
}

/**
 * Read `capabilities.conversation_cache` out of a /props body. Undefined when the
 * server states nothing about a conversation cache. Naming is explicitly advertised
 * independently of persistent cache support. Keep lookup and deletion gated by
 * the existing storage capability.
 */
export function parseConversationCacheRoutes(props: unknown): ConversationCacheRoutes | undefined {
  const cache = asRecord(asRecord(asRecord(props)?.capabilities)?.conversation_cache)
  if (!cache) return undefined
  const routes: ConversationCacheRoutes = { supported: cache.supported === true, naming: false, deletion: false }
  const mode = readToken(cache.mode)
  if (mode) routes.mode = mode
  if (!routes.supported && cache.naming !== true) return routes
  const setName = readSetName(cache.set_name)
  routes.naming = cache.naming === true && setName !== undefined
  if (setName) routes.setName = setName
  if (!routes.supported) return routes
  const remove = readDelete(cache.delete)
  const lookup = readLookup(cache.get)
  routes.deletion = cache.deletion === true && remove !== undefined
  if (remove) routes.delete = remove
  if (lookup) routes.lookup = lookup
  return routes
}

/**
 * The key this chat's cache entries live under: SHA-256 over the UTF-8 bytes of
 * "client:" + the session id, lowercase hex - the recipe /props describes under
 * `identity.hash`. Undefined when there is no id, or when the platform exposes no
 * Web Crypto: the caller then sends nothing rather than guessing a key.
 */
export async function conversationCacheHash(sessionId: string | undefined): Promise<string | undefined> {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!id) return undefined
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return undefined
  try {
    const digest = await subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${CONVERSATION_CACHE_IDENTITY_PREFIX}${id}`)
    )
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined
  } catch {
    return undefined
  }
}
