// Keeps Lamina's conversation cache aligned with Lumina's chats: a renamed chat
// gets its cache label updated, a deleted chat has its cache entries dropped.
//
// Both operations address the stable session id (never the title). The id is sent
// as-is when the route advertises pill addressing - the engine matches it against
// the label of every entry the chat filled the cache with, and one pill covers the
// whole conversation. Otherwise the key is the hash the engine derives from that
// id ("client:" + id, SHA-256), which every build of these routes accepts.
//
// Nothing is sent unless the server asked for it. Each engine root is read once per
// `propsTtlMs` through GET /props (capabilities.conversation_cache), and a control
// call happens only when that answer advertises the capability and describes the
// route to use. An unreachable server, an engine without a cache, or a refused call
// costs one warning: these functions never reject and never block the chat
// operation that triggered them.

import type { StoredTitleLookupOutcome } from '@chatbox/core/application/session'
import {
  type ConversationCacheDelete,
  type ConversationCacheFormats,
  type ConversationCacheRoutes,
  type ConversationCacheSetName,
  conversationCacheHash,
  parseConversationCacheRoutes,
} from '@shared/models/utils/conversation-cache'
import type { PlatformType } from '@shared/platform'
import { getProviderSettings } from '@shared/providers'
import type { SessionHeader, SessionSettings, Settings } from '@shared/types'
import { normalizeOpenAIApiHostAndPath } from '@shared/utils/llm_utils'
import { serverRootOrigin } from '@/utils/model-detector'

const ROUTINE_DIAG_EVENTS = new Set([
  'name handler entered',
  'rename handler fired without a new title',
  'resolved engine root',
  'capability read',
  'control request',
  'control response',
  'addressing',
  'hash key derived',
  'title lookup request',
  'title lookup found nothing',
  'delete handler entered',
])

export interface ConversationCacheRequest {
  origin: string
  /** Path advertised by /props (or "/props" itself for the capability read). */
  path: string
  method: 'GET' | 'POST'
  /** JSON body for POST. */
  body?: Record<string, string>
  apiKey?: string
  timeoutMs: number
}

export interface ConversationCacheResponse {
  status: number
  /** Parsed JSON body; undefined when the response was empty or not JSON. */
  body?: unknown
}

export interface ConversationCacheTransport {
  /** Rejects only on a transport failure; any HTTP status resolves. */
  request(options: ConversationCacheRequest): Promise<ConversationCacheResponse>
}

export interface ConversationCacheSyncDependencies {
  getSettings(): Settings
  /** The session's effective chat settings: its provider names the engine that holds its cache. */
  getSessionSettings(sessionId: string, header?: SessionHeader): Promise<SessionSettings>
  transport: ConversationCacheTransport
  platformType: PlatformType
  log?(message: string, context?: Record<string, unknown>): void
  /**
   * Live-path diagnostics: one record per decision (handler fired, key chosen,
   * request sent, answer received, request skipped). Separate from `log` so the
   * warnings the integration has always emitted keep their exact shape.
   */
  diagnostics?(event: string, context: Record<string, unknown>): void
  now?(): number
  propsTtlMs?: number
  propsTimeoutMs?: number
  controlTimeoutMs?: number
}

export interface ConversationCacheSync {
  /**
   * A committed session write may carry a new title. Send a change from the title
   * already seen, or from the committed previous header on the first event.
   * An unchanged first sighting stays request-free.
   */
  syncSessionName(sessionId: string, name: string, header?: SessionHeader, previousName?: string): Promise<void>
  /**
   * Called while the session rows still exist (session-will-delete): the provider
   * is resolved here, the network calls are left detached so an idle engine cannot
   * delay a deletion.
   */
  captureDeletedSessions(sessionIds: string[]): Promise<void>
  /**
   * Drop one temporary, run-scoped conversation (an Executor-Judge review run)
   * by the exact key its requests rode. The owning session only names the engine
   * root; the key is sent as-is, never derived: a run label of exactly 8 pill-safe
   * characters IS its own canonical engine id (conversation_titles.cpp:
   * conversation_hash), so no hash form of it addresses anything. Never rejects.
   */
  deleteRunConversation(sessionId: string, key: string): Promise<void>
  /** Forget remembered titles once a chat is gone. */
  forgetSessions(sessionIds: string[]): void
  /**
   * The title the engine already stores for this conversation, when its /props
   * advertises a title-read route. Answers `resolved` with the stored title,
   * `pending` when the engine knows the conversation but has no title for it yet
   * (or could not be reached to ask), and `unavailable` - sending nothing further
   * - when the capability is absent or the engine is not one this client manages.
   */
  lookupSessionName(sessionId: string, header?: SessionHeader): Promise<StoredTitleLookupOutcome>
}

interface CacheTarget {
  origin: string
  apiKey?: string
}

const NO_FORMATS: ConversationCacheFormats = { fullHash: true, pillId: false }

/** The charset Lamina accepts for a pill ID (http_server.cpp: cache_pill_id). */
const PILL_ID_PATTERN = /^[A-Za-z0-9_-]+$/
/** Lamina's own pill length cap, used when a route advertises the format without stating it. */
const DEFAULT_PILL_ID_MAX_LENGTH = 8

/**
 * The answers a pill can get that a full hash can answer better: malformed, no
 * such conversation, and one ID shared by two conversations (http_server.cpp:
 * resolve_cache_identity). Any other refusal is about the caller, not the key, so
 * the hash would only cost a second rejected request.
 */
const PILL_RESOLUTION_ERRORS = new Set([400, 404, 409])

/**
 * Title-read answers that say "not yet" rather than "never": the conversation is
 * not resident under the pill key yet, the engine is loading or draining, or the
 * server asked to be asked again. Every one of these is worth another bounded
 * read; the caller decides how many.
 */
function titleReadPending(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || status >= 500
}

/**
 * The conversation's own ID, usable as the control key when the route advertises
 * pill addressing. A chat that sends `lamina_conversation_id` IS a pill: the engine
 * matches the ID against each resident entry's label, and one pill addresses every
 * entry of that conversation, where a full hash addresses a single entry. Older
 * chats carry ids past the limit, and a route that never states the format only
 * takes the hash the engine derives from the id.
 */
function pillKey(sessionId: string, formats: ConversationCacheFormats): string | undefined {
  if (!formats.pillId) return undefined
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!id || !PILL_ID_PATTERN.test(id)) return undefined
  if (id.length > (formats.pillIdMaxLength ?? DEFAULT_PILL_ID_MAX_LENGTH)) return undefined
  return id
}

interface Probe {
  at: number
  routes?: ConversationCacheRoutes
  pending?: Promise<ConversationCacheRoutes | undefined>
}

const DEFAULT_PROPS_TTL_MS = 5 * 60_000
const DEFAULT_PROPS_TIMEOUT_MS = 5_000
const DEFAULT_CONTROL_TIMEOUT_MS = 5_000

/**
 * True for the hosts a user runs an inference engine on: this machine, a LAN
 * address, or a tailnet address (Tailscale's 100.64.0.0/10 range). A public API
 * host has no conversation cache to manage, so it is never probed - unless the
 * model record already says otherwise, which is the case after Detect Model read
 * /props for it.
 */
export function servesLocalEngine(origin: string): boolean {
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  if (/^127\./.test(host)) return true
  if (/^(10|192\.168)\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true
  return false
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300
}

export function createConversationCacheSync(dependencies: ConversationCacheSyncDependencies): ConversationCacheSync {
  const propsTtlMs = dependencies.propsTtlMs ?? DEFAULT_PROPS_TTL_MS
  const propsTimeoutMs = dependencies.propsTimeoutMs ?? DEFAULT_PROPS_TIMEOUT_MS
  const controlTimeoutMs = dependencies.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
  const now = dependencies.now ?? (() => Date.now())
  const log = (message: string, context: Record<string, unknown>): void => {
    try {
      dependencies.log?.(message, context)
    } catch {
      // Diagnostics never change the outcome of a chat operation.
    }
  }

  /**
   * One line per decision of the live path, so a desktop run can be read back out
   * of the app log: which handler fired, what key it addressed, what the server
   * answered, and why a request was skipped. Nothing here changes an outcome.
   */
  const diag = (event: string, context: Record<string, unknown>): void => {
    // Routine per-update decisions fire on every chat update; log only outcomes
    // and failures so a long run does not flood the log.
    if (ROUTINE_DIAG_EVENTS.has(event) || event.startsWith('skipped:') || event.startsWith('title lookup skipped')) return
    try {
      dependencies.diagnostics?.(event, context)
    } catch {
      // Diagnostics never change the outcome of a chat operation.
    }
  }

  /** The capability answer as it drives the decisions below; undefined = nothing known. */
  const summarizeRoutes = (routes?: ConversationCacheRoutes): Record<string, unknown> => {
    if (!routes) return { routes: 'none' }
    return {
      supported: routes.supported,
      naming: routes.naming,
      deletion: routes.deletion,
      mode: routes.mode,
      setName: routes.setName
        ? {
            path: routes.setName.path,
            hashParameter: routes.setName.hashParameter,
            nameParameter: routes.setName.nameParameter,
            formats: routes.setName.formats,
          }
        : undefined,
      delete: routes.delete
        ? { path: routes.delete.path, hashParameter: routes.delete.hashParameter, formats: routes.delete.formats }
        : undefined,
      lookup: routes.lookup
        ? { path: routes.lookup.path, parameter: routes.lookup.parameter, formats: routes.lookup.formats }
        : undefined,
    }
  }

  /** An error the transport raised: the status and body it carries are the useful part. */
  const describeError = (error: unknown): Record<string, unknown> => {
    if (error instanceof Error) {
      const carried = error as Error & { statusCode?: number; responseBody?: string }
      return {
        name: error.name,
        message: error.message,
        statusCode: carried.statusCode,
        responseBody: carried.responseBody,
      }
    }
    return { error: String(error) }
  }

  /** Last title seen per session in this run; the diff is what counts as a rename. */
  const titles = new Map<string, string>()
  /** Capability answers per engine root, including the refusals. */
  const probes = new Map<string, Probe>()

  /**
   * The engine root this chat talks to, from its own provider settings: the same
   * resolution the request path uses, reduced to scheme+authority because /props
   * and the control routes live above the OpenAI-compatible path.
   */
  async function resolveTarget(sessionId: string, header?: SessionHeader): Promise<CacheTarget | undefined> {
    let sessionSettings: SessionSettings
    try {
      sessionSettings = await dependencies.getSessionSettings(sessionId, header)
    } catch (error) {
      diag('skipped: session settings unreadable', { sessionId, error: describeError(error) })
      return undefined
    }
    const provider = sessionSettings?.provider
    if (!provider) {
      diag('skipped: session has no provider', { sessionId })
      return undefined
    }
    const globalSettings = dependencies.getSettings()
    try {
      const { providerSetting, formattedApiHost } = getProviderSettings(
        sessionSettings,
        globalSettings,
        dependencies.platformType
      )
      if (!formattedApiHost) {
        diag('skipped: provider has no apiHost', { sessionId, provider })
        return undefined
      }
      const { apiHost } = normalizeOpenAIApiHostAndPath({
        apiHost: formattedApiHost,
        apiPath: providerSetting?.apiPath,
      })
      const origin = serverRootOrigin(apiHost)
      if (!origin) {
        diag('skipped: apiHost has no server root', { sessionId, provider, formattedApiHost })
        return undefined
      }
      const advertised = (providerSetting?.models ?? []).some(
        (model) => model.modelId === sessionSettings.modelId && model.conversationCache?.supported === true
      )
      if (!advertised && !servesLocalEngine(origin)) {
        diag('skipped: not a local engine and the model does not advertise a cache', {
          sessionId,
          provider,
          modelId: sessionSettings.modelId,
          origin,
        })
        return undefined
      }
      diag('resolved engine root', {
        sessionId,
        provider,
        modelId: sessionSettings.modelId,
        apiHost,
        origin,
        advertisedByModel: advertised,
        localEngine: servesLocalEngine(origin),
        hasApiKey: Boolean(providerSetting?.apiKey),
      })
      return { origin, apiKey: providerSetting?.apiKey }
    } catch (error) {
      diag('skipped: provider settings failed to resolve', { sessionId, provider, error: describeError(error) })
      return undefined
    }
  }

  /** GET /props for one root, at most once per propsTtlMs; concurrent callers share the read. */
  function routesFor(target: CacheTarget): Promise<ConversationCacheRoutes | undefined> {
    const cached = probes.get(target.origin)
    if (cached && now() - cached.at < propsTtlMs) {
      if (cached.pending) return cached.pending
      return Promise.resolve(cached.routes)
    }
    const pending = probeProps(target)
    probes.set(target.origin, { at: now(), pending })
    return pending
  }

  async function probeProps(target: CacheTarget): Promise<ConversationCacheRoutes | undefined> {
    try {
      const response = await dependencies.transport.request({
        origin: target.origin,
        path: '/props',
        method: 'GET',
        apiKey: target.apiKey,
        timeoutMs: propsTimeoutMs,
      })
      const routes = isOk(response.status) ? parseConversationCacheRoutes(response.body) : undefined
      diag('capability read', {
        origin: target.origin,
        status: response.status,
        advertised: summarizeRoutes(routes),
      })
      probes.set(target.origin, { at: now(), routes })
      return routes
    } catch (error) {
      diag('capability read failed', { origin: target.origin, error: describeError(error) })
      probes.set(target.origin, { at: now() })
      return undefined
    }
  }

  async function control(
    target: CacheTarget,
    path: string,
    body: Record<string, string>,
    sessionId: string,
    /** A pill attempt that a hash retry can follow stays quiet: the fallback is the plan. */
    quiet = false
  ): Promise<number | undefined> {
    try {
      diag('control request', {
        sessionId,
        request: `${'POST'} ${target.origin}${path}`,
        body,
        timeoutMs: controlTimeoutMs,
        quiet,
      })
      const response = await dependencies.transport.request({
        origin: target.origin,
        path,
        method: 'POST',
        body,
        apiKey: target.apiKey,
        timeoutMs: controlTimeoutMs,
      })
      diag('control response', {
        sessionId,
        request: `POST ${target.origin}${path}`,
        status: response.status,
        body: response.body,
      })
      if (!isOk(response.status) && !quiet) {
        log('Conversation cache refused a control request', { sessionId, path, status: response.status })
      }
      return response.status
    } catch (error) {
      // The transport rejected: with this transport that is either a real network
      // failure or an HTTP status the transport turned into an exception. The
      // diagnostic records which, because the caller cannot tell them apart.
      diag('control request rejected', {
        sessionId,
        request: `POST ${target.origin}${path}`,
        quiet,
        error: describeError(error),
      })
      if (!quiet) log('Conversation cache control request failed', { sessionId, path, error })
      return undefined
    }
  }

  /**
   * Addresses one conversation with the key the chat already rides on every
   * request, falling back to the hash the engine derives from that id.
   *
   * The id is preferred: one pill names the whole conversation and every entry of
   * it this server holds, where a full hash names a single snapshot, so a pill
   * reaches the pair a compaction leaves behind. It resolves only against entries
   * that are resident or linked, so an idle-unloaded engine answers 404; the hash
   * is accepted regardless and is how a rename survives an unload. A route that
   * never advertises pill addressing, or a chat whose id is longer than the stated
   * limit, goes straight to the hash.
   */
  async function address(
    target: CacheTarget,
    route: ConversationCacheSetName | ConversationCacheDelete,
    sessionId: string,
    /** The name parameter for set_name; absent on the delete route. */
    title?: string
  ): Promise<void> {
    const formats = route.formats ?? NO_FORMATS
    const nameParameter = 'nameParameter' in route ? route.nameParameter : undefined
    const body = (key: string): Record<string, string> =>
      title === undefined || !nameParameter
        ? { [route.hashParameter]: key }
        : { [route.hashParameter]: key, [nameParameter]: title }
    const key = pillKey(sessionId, formats)
    diag('addressing', {
      sessionId,
      route: route.path,
      advertisedFormats: formats,
      key: key ?? null,
      keyForm: key ? 'pill' : formats.pillId ? 'id-unusable-as-pill' : 'pill-not-advertised',
    })
    if (key) {
      // A pill attempt that the hash can answer stays unlogged: the retry is the plan.
      const status = await control(target, route.path, body(key), sessionId, formats.fullHash)
      if (status === undefined) {
        // Nothing distinguishes "the request never landed" from "the transport
        // turned a refusal into an exception" here, and this early return is where
        // a swallowed 4xx hides: the hash fallback below never runs.
        diag('pill attempt ended with no status; no fallback taken', { sessionId, route: route.path })
        return
      }
      if (isOk(status)) {
        diag('settled by pill', { sessionId, route: route.path, status })
        return
      }
      // With no hash to fall back on, control already reported the refusal.
      if (!formats.fullHash) {
        diag('pill-only route; no hash fallback exists', { sessionId, route: route.path, status })
        return
      }
      if (!PILL_RESOLUTION_ERRORS.has(status)) {
        diag('refusal the hash cannot answer; no fallback taken', { sessionId, route: route.path, status })
        log('Conversation cache refused a control request', { sessionId, path: route.path, status })
        return
      }
      diag('pill unresolved; falling back to the derived hash', { sessionId, route: route.path, status })
    }
    const hash = await conversationCacheHash(sessionId)
    if (!hash) {
      diag('skipped: no cache hash available', {
        sessionId,
        route: route.path,
        webCrypto: Boolean(globalThis.crypto?.subtle),
      })
      return
    }
    diag('hash key derived', { sessionId, route: route.path, hash })
    await control(target, route.path, body(hash), sessionId)
  }

  /**
   * Reads the conversation's stored title from the route /props advertises under
   * `get`, keyed the same way the control calls are: the id itself when the route
   * states pill addressing, otherwise the derived "client:"+id hash. An answer
   * with no title, a refusal that says "not resident / engine busy", and a request
   * that never landed all read as `pending`: the engine may still be writing the
   * title. Only a missing capability, a foreign engine, or a refusal about the
   * request itself reads as `unavailable`, so the caller stops asking and generates.
   */
  async function lookupSessionName(sessionId: string, header?: SessionHeader): Promise<StoredTitleLookupOutcome> {
    const target = await resolveTarget(sessionId, header)
    if (!target) return { status: 'unavailable' }
    const routes = await routesFor(target)
    if (!routes?.lookup) {
      diag('title lookup skipped: server does not advertise a usable title read', {
        sessionId,
        advertised: summarizeRoutes(routes),
      })
      return { status: 'unavailable' }
    }
    const formats = routes.lookup.formats ?? NO_FORMATS
    const key = pillKey(sessionId, formats) ?? (await conversationCacheHash(sessionId))
    if (!key) {
      diag('title lookup skipped: no cache key available', { sessionId, route: routes.lookup.path })
      return { status: 'unavailable' }
    }
    const path = `${routes.lookup.path}?${routes.lookup.parameter}=${encodeURIComponent(key)}`
    const titleBeforeRead = titles.get(sessionId)
    try {
      diag('title lookup request', { sessionId, request: `GET ${target.origin}${path}` })
      const response = await dependencies.transport.request({
        origin: target.origin,
        path,
        method: 'GET',
        apiKey: target.apiKey,
        timeoutMs: controlTimeoutMs,
      })
      if (!isOk(response.status)) {
        diag('title lookup refused', { sessionId, route: routes.lookup.path, status: response.status })
        return titleReadPending(response.status) ? { status: 'pending' } : { status: 'unavailable' }
      }
      const body =
        typeof response.body === 'object' && response.body !== null
          ? (response.body as Record<string, unknown>)
          : undefined
      const title = typeof body?.title === 'string' ? body.title.trim() : ''
      if (!title) {
        // The engine answered for this conversation and has no title yet: the turn
        // that produces it may still be running.
        diag('title lookup found nothing', { sessionId, route: routes.lookup.path, status: response.status })
        return { status: 'pending' }
      }
      diag('title lookup answered', { sessionId, route: routes.lookup.path, title })
      // The engine already owns this title. Treat a subsequent local commit of
      // the same title as a no-op, without clobbering a concurrent local rename.
      if (titles.get(sessionId) === titleBeforeRead) titles.set(sessionId, title)
      return { status: 'resolved', title }
    } catch (error) {
      // The request never landed - engine draining, restarting, or busy finishing
      // the turn. Nothing here says a title will not exist, so this stays pending.
      diag('title lookup failed', { sessionId, route: routes.lookup.path, error: describeError(error) })
      return { status: 'pending' }
    }
  }

  async function rename(sessionId: string, requested: string, header?: SessionHeader, previousName?: string): Promise<void> {
    const title = typeof requested === 'string' ? requested.trim() : ''
    // A committed rename can be the first event observed after opening or restarting.
    // Use its durable previous header rather than dropping the actual title change.
    const seen = titles.get(sessionId) ?? previousName?.trim()
    titles.set(sessionId, title)
    if (!title || seen === undefined || seen === title) {
      diag('rename handler fired without a new title', {
        sessionId,
        title: title || null,
        firstSighting: seen === undefined,
        unchanged: seen === title,
      })
      return
    }
    diag('rename handler fired', { sessionId, from: seen, to: title })
    const target = await resolveTarget(sessionId, header)
    if (!target) return
    const routes = await routesFor(target)
    if (!routes?.naming || !routes.setName) {
      diag('skipped: server does not advertise usable naming', {
        sessionId,
        advertised: summarizeRoutes(routes),
      })
      return
    }
    await address(target, routes.setName, sessionId, title)
  }

  /**
   * The run-scoped deletion: the advertised delete route, addressed with the
   * caller's exact key. No pill/hash derivation runs here (address() derives keys
   * from a session id), and there is no hash fallback on refusal: a 404 means the
   * engine no longer holds the conversation, and the derived "client:"+key hash
   * is a key none of this conversation's entries stand under, so a fallback would
   * only add a junk exclusion.
   */
  async function deleteRunConversation(sessionId: string, key: string): Promise<void> {
    const runKey = typeof key === 'string' ? key.trim() : ''
    if (!runKey) return
    try {
      const target = await resolveTarget(sessionId)
      if (!target) return
      const routes = await routesFor(target)
      if (!routes?.deletion || !routes.delete) {
        diag('run deletion skipped: server does not advertise usable deletion', {
          sessionId,
          runKey,
          advertised: summarizeRoutes(routes),
        })
        return
      }
      diag('run deletion', { sessionId, runKey, route: routes.delete.path })
      await control(target, routes.delete.path, { [routes.delete.hashParameter]: runKey }, sessionId)
    } catch (error) {
      diag('run deletion threw', { sessionId, runKey, error: describeError(error) })
      log('Conversation cache run deletion failed', { sessionId, runKey, error })
    }
  }

  async function drop(target: CacheTarget, sessionId: string): Promise<void> {
    const routes = await routesFor(target)
    if (!routes) {
      diag('skipped: no capability answer for the deleted chat', { sessionId, origin: target.origin })
      return
    }
    if (routes.deletion && routes.delete) {
      await address(target, routes.delete, sessionId)
    } else {
      diag('skipped: server does not advertise usable deletion', {
        sessionId,
        origin: target.origin,
        advertised: summarizeRoutes(routes),
      })
    }
    // The Monitor's persisted label rides the same key and the server never prunes
    // it, so an empty name clears it with the entries (http_server.cpp:
    // sanitize_name empty -> names.erase(hash)).
    if (routes.naming && routes.setName) {
      await address(target, routes.setName, sessionId, '')
    }
  }

  return {
    async syncSessionName(sessionId, name, header, previousName) {
      diag('name handler entered', { sessionId, name })
      try {
        await rename(sessionId, name, header, previousName)
      } catch (error) {
        diag('name sync threw', { sessionId, error: describeError(error) })
        log('Conversation cache name sync failed', { sessionId, error })
      }
    },

    async captureDeletedSessions(sessionIds) {
      diag('delete handler entered', { sessionIds })
      if (!sessionIds.length) return
      // Only the engine root has to be read while the rows still exist; the key is
      // derived from the session id alone, so it can wait until the call is made.
      let prepared: (CacheTarget | undefined)[]
      try {
        prepared = await Promise.all(sessionIds.map((sessionId) => resolveTarget(sessionId)))
      } catch (error) {
        diag('deletion setup threw', { sessionIds, error: describeError(error) })
        log('Conversation cache deletion setup failed', { error })
        prepared = []
      }
      diag('delete handler captured engine roots', {
        sessionIds,
        roots: prepared.map((target) => target?.origin ?? null),
      })
      for (const sessionId of sessionIds) titles.delete(sessionId)
      prepared.forEach((target, index) => {
        if (target) void drop(target, sessionIds[index])
      })
    },

    forgetSessions(sessionIds) {
      diag('forgetting remembered titles', { sessionIds })
      for (const sessionId of sessionIds) titles.delete(sessionId)
    },

    deleteRunConversation,

    lookupSessionName,
  }
}
