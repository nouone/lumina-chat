import type { WebContents } from 'electron'
import type { PageDebugger } from './page-debugger'
import type { PageTracker } from './page-tracker'

/**
 * Real input for run scripts. `browser.click`, `fill` and `press` call this binding; main answers by
 * sending trusted mouse and keyboard events to that page through DevTools. They go to this page only:
 * the OS cursor, other windows and other tabs are untouched. Without the binding (the debugger is
 * held elsewhere) the helpers fall back to synthetic events.
 */
export const PAGE_INPUT_BINDING = '__luminaInput'

export type PageInputRequest = { operation: string; id: number } & (
  | { kind: 'click'; x: number; y: number }
  | { kind: 'insertText'; text: string }
  | { kind: 'key'; key: string }
  /** No input: a line for the main log, such as why a click fell back to synthetic events. */
  | { kind: 'note'; text: string }
)

const MAX_TEXT = 100_000

export function parsePageInputRequest(payload: string): PageInputRequest | undefined {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(payload)
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object') return undefined
  const { operation, id, kind } = raw
  if (typeof operation !== 'string' || !Number.isInteger(id)) return undefined
  const base = { operation, id: id as number }
  const coordinate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 100_000
  if (kind === 'click' && coordinate(raw.x) && coordinate(raw.y)) {
    return { ...base, kind, x: raw.x as number, y: raw.y as number }
  }
  if (kind === 'insertText' && typeof raw.text === 'string' && raw.text.length <= MAX_TEXT) {
    return { ...base, kind, text: raw.text }
  }
  if (kind === 'note' && typeof raw.text === 'string' && raw.text.length <= 500) {
    return { ...base, kind, text: raw.text }
  }
  if (kind === 'key' && typeof raw.key === 'string' && raw.key.length > 0 && raw.key.length <= 32) {
    return { ...base, kind, key: raw.key }
  }
  return undefined
}

const NAMED_KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
}

/** The DevTools description of a key, or undefined for one this module does not know. */
export function keyDefinition(key: string): { key: string; code: string; keyCode: number; text?: string } | undefined {
  const named = NAMED_KEYS[key]
  if (named) return { key, ...named }
  if ([...key].length !== 1) return undefined
  const upper = key.toUpperCase()
  if (/^[A-Z]$/.test(upper)) return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key }
  if (/^[0-9]$/.test(key)) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key }
  return { key, code: '', keyCode: 0, text: key }
}

export async function dispatchPageInput(debug: PageDebugger, request: PageInputRequest): Promise<void> {
  if (request.kind === 'click') {
    const at = { x: request.x, y: request.y }
    await debug.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
    await debug.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 })
    await debug.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 })
    return
  }
  if (request.kind === 'note') return
  if (request.kind === 'insertText') {
    await debug.send('Input.insertText', { text: request.text })
    return
  }
  const key = keyDefinition(request.key)
  if (!key) throw new Error(`Unknown key ${request.key}`)
  const common = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode }
  await debug.send('Input.dispatchKeyEvent', {
    type: key.text ? 'keyDown' : 'rawKeyDown',
    ...common,
    ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}),
  })
  await debug.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
}

/** Installs the binding per DevTools session and answers calls from the runs it was opened for. */
export class PageInputBridge {
  /** Run operation keys that may ask for input, with their page. */
  private readonly runs = new Map<string, PageTracker>()
  private readonly sessions = new WeakMap<PageDebugger, { session: number; stop: () => void }>()

  /** `trace` writes one line per delivered or failed input to the main log. */
  constructor(private readonly trace: (line: string) => void = () => undefined) {}

  /** Makes the binding available in `contents`; throws when the debugger is held elsewhere. */
  async prepare(debug: PageDebugger, contents: WebContents): Promise<void> {
    const known = this.sessions.get(debug)
    if (known && known.session === debug.session && debug.session !== 0) return
    known?.stop()
    await debug.send('Runtime.enable')
    await debug.send('Runtime.addBinding', { name: PAGE_INPUT_BINDING })
    const stop = debug.onEvent((method, params) => {
      if (method === 'Runtime.bindingCalled') void this.handle(debug, contents, params)
    })
    this.sessions.set(debug, { session: debug.session, stop })
  }

  /** Lets the run with `operationKey` ask for input until the returned function is called. */
  begin(operationKey: string, page: PageTracker): () => void {
    this.runs.set(operationKey, page)
    return () => {
      if (this.runs.get(operationKey) === page) this.runs.delete(operationKey)
    }
  }

  private async handle(debug: PageDebugger, contents: WebContents, params: unknown): Promise<void> {
    const { name, payload } = (params ?? {}) as { name?: unknown; payload?: unknown }
    if (name !== PAGE_INPUT_BINDING || typeof payload !== 'string') return
    const request = parsePageInputRequest(payload)
    const page = request && this.runs.get(request.operation)
    if (!request || !page) return
    let error: string | null = null
    try {
      await page.withHostInput(() => dispatchPageInput(debug, request))
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure)
    }
    this.trace(
      request.kind === 'note'
        ? `[browser] ${request.text}`
        : `[browser] real input ${request.kind}${error ? ` failed: ${error}` : ' delivered'}`
    )
    if (contents.isDestroyed()) return
    const answer = `(() => {
      const operation = window[${JSON.stringify(request.operation)}];
      if (operation && typeof operation.inputDone === 'function') operation.inputDone(${request.id}, ${JSON.stringify(error)});
    })()`
    await contents.executeJavaScript(answer).catch(() => undefined)
  }
}
