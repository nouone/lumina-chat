import { ChatboxAIAPIError } from '@shared/models/errors'
import { searchNativeWeb } from '@shared/services/native-web-search'
import { ToolPolicyError } from '@shared/tool-admission'
import { isBlockedSiteUrl, mentionsBlockedSite } from '@shared/tool-policy'
import {
  buildParseLinkResult,
  DEFAULT_PARSE_LINK_MAX_CHARS,
  PARSE_LINK_MAX_CHARS,
  PARSE_LINK_MIN_CHARS,
  type ParseLinkToolResult,
  type WebSearchToolResult,
} from '@shared/web-search-tool'
import { truncate } from 'lodash'
import { parseHTML } from 'linkedom'
import { ofetch } from 'ofetch'

const MAX_CONTEXT_ITEMS = 10
const MAX_PAGE_CHARS = 1_000_000
const BING_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

export type MainHostWebSearchProvider = 'build-in' | 'bing' | 'tavily' | 'bocha' | 'querit' | 'searxng'

export interface MainHostWebToolsOptions {
  /** The configured search provider, read from main-owned settings. */
  settings: {
    provider: MainHostWebSearchProvider
    tavilyApiKey?: string
    bochaApiKey?: string
    queritApiKey?: string
    queritMaxResults?: number
    queritTimeRange?: string | null
    searxngBaseUrl?: string
  }
  /** Effective blocked-site domains; a blocked query or URL is denied before any network call. */
  blockedSites: readonly string[]
  /** Local page fetch with redirects disabled, mirroring the renderer's run-history parse path. */
  managedPageFetch?: boolean
  signal?: AbortSignal
}

type SearchItem = WebSearchToolResult['searchResults'][number]

function unsupportedProvider(provider: string): Error {
  const technical = `parse_link is not supported by the configured search provider "${provider}"`
  return ChatboxAIAPIError.fromCodeName(technical, 'parse_link_not_supported') ?? new Error(technical)
}

function parseLinkFailed(technical: string): Error {
  return ChatboxAIAPIError.fromCodeName(technical, 'parse_link_failed') ?? new Error(technical)
}

/** Bing serves an empty shell to non-browser clients; present a desktop browser like the renderer. */
function bingFetch(): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    if (!headers.has('User-Agent')) headers.set('User-Agent', BING_USER_AGENT)
    return fetch(input, { ...init, headers })
  }
}

async function searchWithConfiguredProvider(
  query: string,
  options: MainHostWebToolsOptions
): Promise<SearchItem[]> {
  const { settings, signal } = options
  switch (settings.provider) {
    case 'bing':
      return await searchNativeWeb(query, { provider: 'bing', signal, fetchFn: bingFetch() })
    case 'tavily':
      if (!settings.tavilyApiKey) {
        throw (
          ChatboxAIAPIError.fromCodeName('tavily_api_key_required', 'tavily_api_key_required') ??
          new Error('Tavily API key is required')
        )
      }
      return await searchNativeWeb(query, { provider: 'tavily', apiKey: settings.tavilyApiKey, signal })
    case 'bocha':
      if (!settings.bochaApiKey) {
        throw (
          ChatboxAIAPIError.fromCodeName('bocha_api_key_required', 'bocha_api_key_required') ??
          new Error('BoCha API key is required')
        )
      }
      return await searchNativeWeb(query, { provider: 'bocha', apiKey: settings.bochaApiKey, signal })
    case 'querit':
      if (!settings.queritApiKey) {
        throw (
          ChatboxAIAPIError.fromCodeName('querit_api_key_required', 'querit_api_key_required') ??
          new Error('Querit API key is required')
        )
      }
      return await searchNativeWeb(query, {
        provider: 'querit',
        apiKey: settings.queritApiKey,
        maxResults: settings.queritMaxResults,
        queritTimeRange: settings.queritTimeRange ?? null,
        signal,
      })
    case 'searxng': {
      const host = (settings.searxngBaseUrl ?? '').trim().replace(/\/+$/, '')
      if (!host) {
        throw (
          ChatboxAIAPIError.fromCodeName('searxng_base_url_required', 'searxng_base_url_required') ??
          new Error('SearXNG instance URL is required')
        )
      }
      return await searchNativeWeb(query, { provider: 'searxng', apiHost: host, signal })
    }
    default:
      // Vendor Chatbox services are disabled in Lumina Chat, so `build-in` has no usable endpoint.
      throw new Error(`Unsupported search provider: ${settings.provider}`)
  }
}

/**
 * Main-side web_search: the same blocked-site guard, provider settings and
 * result shape as the renderer executor, including the keyless Bing fallback.
 */
export async function executeMainHostWebSearch(
  input: { query: string },
  options: MainHostWebToolsOptions
): Promise<{ query: string; searchResults: SearchItem[] }> {
  const { query } = input
  const domains = options.blockedSites
  if (mentionsBlockedSite(query, domains)) throw new ToolPolicyError('blocked site')
  let items: SearchItem[]
  try {
    items = await searchWithConfiguredProvider(query, options)
  } catch (error) {
    if (
      options.settings.provider === 'bing' ||
      options.signal?.aborted ||
      error instanceof ToolPolicyError
    ) {
      throw error
    }
    items = await searchNativeWeb(query, { provider: 'bing', signal: options.signal, fetchFn: bingFetch() })
  }
  return {
    query,
    searchResults: items
      .slice(0, MAX_CONTEXT_ITEMS)
      .map((item) => ({
        title: item.title,
        snippet: truncate(item.snippet, { length: 150 }),
        link: item.link,
      }))
      .filter((item) => !isBlockedSiteUrl(item.link, domains)),
  }
}

/** Title and visible text of fetched HTML; template contents stay inert. */
function pageFromHtml(html: string): { title: string; content: string } {
  const { document } = parseHTML(html)
  const title = document.querySelector('title')?.textContent ?? ''
  document.querySelectorAll('title, script, style, noscript, template').forEach((element) => element.remove())
  return { title, content: document.body?.textContent ?? '' }
}

async function fetchManagedPage(url: URL, blockedSites: readonly string[], signal?: AbortSignal): Promise<string> {
  // Hosted parsers follow redirects on a server Lumina cannot control, so fetch
  // locally with credentials omitted and redirects refused.
  if (isBlockedSiteUrl(url.href, blockedSites)) throw new ToolPolicyError('blocked site')
  const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error(`Page fetch failed (HTTP ${response.status}).`)
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  let html = ''
  try {
    while (reader && html.length < MAX_PAGE_CHARS) {
      const { done, value } = await reader.read()
      if (done) break
      html += decoder.decode(value.subarray(0, MAX_PAGE_CHARS - html.length), { stream: true })
    }
    html += decoder.decode()
  } finally {
    await reader?.cancel().catch(() => {})
  }
  return html
}

async function tavilyParseLink(url: string, apiKey: string, signal?: AbortSignal) {
  const response = await ofetch<{
    results?: Array<{ url?: string; raw_content?: string }>
    failed_results?: Array<{ url?: string }>
  }>('https://api.tavily.com/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: { urls: [url] },
    signal,
  })
  const result = response.results?.[0]
  if (!result) {
    const failedUrl = response.failed_results?.[0]?.url ?? url
    throw parseLinkFailed(`Tavily extract API returned no results for ${failedUrl}`)
  }
  const resultUrl = typeof result.url === 'string' && result.url.trim() ? result.url : url
  let title = resultUrl
  try {
    const hostname = new URL(resultUrl).hostname
    if (hostname) title = hostname
  } catch {}
  return { url: resultUrl, title, content: result.raw_content ?? '' }
}

/**
 * Main-side parse_link: a local redirect-disabled page fetch when run history is
 * on, otherwise the configured search provider's parser. The Classic `build-in`
 * Chatbox endpoint is unavailable because vendor services are disabled.
 */
export async function executeMainHostParseLink(
  input: { url: string; maxLength?: number },
  options: MainHostWebToolsOptions
): Promise<ParseLinkToolResult> {
  const maxLength = input.maxLength ?? DEFAULT_PARSE_LINK_MAX_CHARS
  const normalizedMaxLength = Math.min(Math.max(maxLength, PARSE_LINK_MIN_CHARS), PARSE_LINK_MAX_CHARS)
  let parsedUrl: URL
  try {
    parsedUrl = new URL(input.url)
  } catch {
    throw new Error('Page fetch requires an HTTP(S) URL without credentials.')
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw new Error('Page fetch requires an HTTP(S) URL without credentials.')
  }
  if (isBlockedSiteUrl(parsedUrl.href, options.blockedSites)) throw new ToolPolicyError('blocked site')
  if (options.managedPageFetch) {
    const html = await fetchManagedPage(parsedUrl, options.blockedSites, options.signal)
    const page = pageFromHtml(html)
    return buildParseLinkResult({
      url: parsedUrl.href,
      title: page.title,
      content: page.content,
      maxLength: normalizedMaxLength,
    })
  }
  if (options.settings.provider === 'tavily') {
    if (!options.settings.tavilyApiKey) throw parseLinkFailed('Tavily API key is required')
    const result = await tavilyParseLink(input.url, options.settings.tavilyApiKey, options.signal)
    if (isBlockedSiteUrl(result.url, options.blockedSites)) throw new ToolPolicyError('blocked site')
    return buildParseLinkResult({ ...result, maxLength: normalizedMaxLength })
  }
  throw unsupportedProvider(options.settings.provider)
}
