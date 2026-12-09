// The conversation cache's own HTTP transport.
//
// ConversationCacheTransport's contract is that any HTTP status resolves and only a
// transport failure rejects, because cache-sync.ts decides its pill -> hash fallback
// from the status itself (400/404/409 are "this key did not resolve", anything else
// is about the caller). apiRequest does not honour that: doRequest() throws ApiError
// for every non-2xx answer. Routed straight through, a Lamina 404 for an
// unresolvable pill ID is indistinguishable from an unreachable engine, so
// address() takes its `status === undefined` early return and the derived-hash
// request - the only key a non-resident conversation answers to - is never sent.
//
// This adapter converts an ApiError back into the status and body the server
// actually answered, and leaves genuine failures (NetworkError, abort, DNS,
// connection refused) rejecting, which is what the contract calls a transport
// failure. Global apiRequest behavior is untouched: every other caller keeps its
// throw-on-error contract.

import { apiRequest } from '@/utils/request'
import type { ConversationCacheRequest, ConversationCacheResponse, ConversationCacheTransport } from './cache-sync'

interface ApiRequestOptions {
  useProxy: boolean
  retry: number
  signal: AbortSignal
}

export interface ApiRequestLike {
  get(url: string, headers: Record<string, string>, options: Partial<ApiRequestOptions>): Promise<Response>
  post(
    url: string,
    headers: Record<string, string>,
    body: string,
    options: Partial<ApiRequestOptions>
  ): Promise<Response>
}

/** Parse a response body without ever failing the request that carried it. */
async function readResponse(response: Response): Promise<{ body?: unknown; text: string }> {
  const text = await response.text().catch(() => '')
  if (!text) return { text }
  try {
    return { body: JSON.parse(text), text }
  } catch {
    return { text }
  }
}

/**
 * The status a refusal carries, or undefined when this is not one.
 *
 * Read structurally rather than with `instanceof ApiError`: the renderer and the
 * main process each bundle their own copy of that class, so identity is not a
 * reliable test, while `statusCode` is exactly what matters here. NetworkError,
 * an abort, and a connection failure carry no status and stay rejections.
 */
function carriedStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined
  const status = (error as Error & { statusCode?: unknown }).statusCode
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined
}

export function createApiRequestTransport(
  request: ApiRequestLike = apiRequest,
  log?: (event: string, context: Record<string, unknown>) => void
): ConversationCacheTransport {
  return {
    async request({ origin, path, method, body, apiKey, timeoutMs }: ConversationCacheRequest): Promise<ConversationCacheResponse> {
      const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
      const options: ApiRequestOptions = { useProxy: true, retry: 0, signal: AbortSignal.timeout(timeoutMs) }
      const url = `${origin}${path}`
      log?.('outgoing', {
        url,
        method,
        useProxy: options.useProxy,
        timeoutMs,
        hasApiKey: Boolean(apiKey),
        body: body ?? null,
      })
      let response: Response
      try {
        response =
          method === 'GET'
            ? await request.get(url, headers, options)
            : await request.post(url, { ...headers, 'Content-Type': 'application/json' }, JSON.stringify(body ?? {}), options)
      } catch (error) {
        const status = carriedStatus(error)
        if (status === undefined) throw error
        // A refusal is an answer, not a failure: hand the caller the status and any
        // body the server sent (ApiError keeps the response text verbatim).
        const carried = (error as Error & { responseBody?: unknown }).responseBody
        const text = typeof carried === 'string' ? carried : ''
        let parsed: unknown
        if (text) {
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = undefined
          }
        }
        log?.('answered', { url, method, status, body: parsed, text })
        return { status, body: parsed }
      }
      const { body: parsed, text } = await readResponse(response)
      log?.('answered', { url, method, status: response.status, body: parsed, text })
      return { status: response.status, body: parsed }
    },
  }
}
