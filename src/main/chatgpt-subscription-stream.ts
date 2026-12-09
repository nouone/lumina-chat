import { subscriptionLimitMessage } from '../shared/oauth/chatgpt-subscription-shared'

const terminalEvents = new Set(['response.completed', 'response.failed', 'response.incomplete', 'error'])

function expectTerminalEvent() {
  const decoder = new TextDecoder()
  let pending = ''
  let eventData: string[] = []
  let terminal = false

  function readLine(line: string) {
    if (line.startsWith('data:')) {
      eventData.push(line.slice(5).trimStart())
    } else if (!line && eventData.length) {
      try {
        terminal ||= terminalEvents.has(JSON.parse(eventData.join('\n')).type)
      } catch {
        // The SDK handles malformed events. A malformed frame cannot complete the request.
      }
      eventData = []
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!terminal) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
        pending = lines.pop() ?? ''
        for (const line of lines) readLine(line)
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (terminal) return
      readLine(pending + decoder.decode())
      readLine('')
      if (!terminal) throw new Error('ChatGPT response stream ended before completion.')
    },
  })
}

export async function protectSubscriptionResponse(response: Response, streaming: boolean): Promise<Response> {
  const headers = new Headers()
  for (const name of ['content-type', 'retry-after', 'x-request-id']) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  if (!response.ok) {
    headers.set('content-type', 'application/json')
    const body = await response.json().catch(() => null)
    if (response.status === 429) {
      const code = typeof body?.error?.code === 'string' ? body.error.code : undefined
      return Response.json({ error: { message: subscriptionLimitMessage, code } }, { status: 429, headers })
    }
    if (response.status === 401) {
      return Response.json(
        {
          error: {
            message: 'OpenAI rejected the ChatGPT session. Check plan access or reconnect in Lumina settings.',
            code: typeof body?.error?.code === 'string' ? body.error.code : undefined,
          },
        },
        { status: 401, headers }
      )
    }
    // Pass machine-readable error fields, never authentication headers, cookies, or raw
    // diagnostic bodies whose message could be displayed or logged outside Electron main.
    const code = typeof body?.error?.code === 'string' ? body.error.code : undefined
    const param = typeof body?.error?.param === 'string' ? body.error.param : undefined
    return Response.json(
      { error: { message: `ChatGPT Subscription request failed (HTTP ${response.status}).`, code, param } },
      { status: response.status, headers }
    )
  }

  if (!streaming) return new Response(response.body, { status: response.status, headers })
  const contentType = headers.get('content-type')
  if (!response.body || (contentType && !/^text\/event-stream(?:\s*;|$)/i.test(contentType))) {
    await response.body?.cancel()
    throw new Error('OpenAI did not return a ChatGPT response stream.')
  }
  headers.set('content-type', 'text/event-stream')
  return new Response(response.body.pipeThrough(expectTerminalEvent()), { status: response.status, headers })
}
