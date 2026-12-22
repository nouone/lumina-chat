import {
  BUILT_IN_BROWSER_MAX_TABS,
  BUILT_IN_BROWSER_MAX_UPLOAD_FILES,
  BUILT_IN_BROWSER_TOOL_NAME,
  type BuiltInBrowserCommand,
  type BuiltInBrowserDownload,
  type BuiltInBrowserPageEvents,
  type BuiltInBrowserPageView,
  type BuiltInBrowserRequest,
  type BuiltInBrowserResults,
  type BuiltInBrowserRunPage,
  type BuiltInBrowserTabs,
} from '@shared/built-in-browser'
import { browserNetworkOrigin } from '@shared/browser-origin'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import { BUILT_IN_BROWSER_SKILL_NAME } from './built-in-browser-skill'
import { asRecord, numberField, stringField, toTextModelOutput } from './model-output'

/** What the browser tool needs of a conversation's pages: the window's IPC browser or main's own. */
export interface BrowserRequester {
  request<Request extends BuiltInBrowserRequest>(
    request: Request,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BuiltInBrowserResults[Request['kind']]>
  getTabs(): Promise<BuiltInBrowserTabs>
}

const DEFAULT_READ_MAX_CHARS = 12_000
const INTERACTIVE_PAGE_HINT =
  'This page was read as its visible text rather than an article. The snapshot command outlines its controls, fields and links with references to act on.'
export const DEFAULT_RUN_TIMEOUT_MS = 5_000
export const UPLOAD_TIMEOUT_MS = 20_000

export interface BrowserToolInput {
  command: BuiltInBrowserCommand
  url?: string
  tab?: string
  newTab?: boolean
  page?: string
  code?: string
  maxLength?: number
  timeoutMs?: number
  scope?: string
  query?: string
  cursor?: string
  download?: boolean
  target?: string
  files?: string[]
}


const USER_INTERACTED_NOTE =
  'The user clicked, typed or scrolled in this page since your last browser call. Their actions take priority; do not undo them.'

/** Names the page a read result describes and what happened on it since the previous result. */
function pageLines(record: Record<string, unknown> | null): string[] {
  const title = stringField(record, 'title')
  const url = stringField(record, 'url')
  const tab = stringField(record, 'tab')
  const page = stringField(record, 'page')
  const settled = record?.settledOperations
  const downloads = record?.downloads
  const tabs = record?.tabs
  return [
    title ? `Title: ${title}` : undefined,
    url ? `URL: ${url}` : undefined,
    tab ? `Tab: ${tab}` : undefined,
    page ? `Page: ${page}` : undefined,
    Array.isArray(tabs) && tabs.length ? `Open tabs: ${JSON.stringify(tabs)}` : undefined,
    record?.note === USER_INTERACTED_NOTE ? `Note: ${USER_INTERACTED_NOTE}` : undefined,
    Array.isArray(downloads) && downloads.length ? `Downloads: ${JSON.stringify(downloads)}` : undefined,
    Array.isArray(settled) && settled.length ? `Earlier runs finished: ${JSON.stringify(settled)}` : undefined,
  ].filter((line): line is string => line !== undefined)
}

function formatReadOutput(output: unknown): string {
  const record = asRecord(output)
  const error = stringField(record, 'error')
  if (error) return [`Error: ${error}`, ...pageLines(record)].join('\n')
  const content = stringField(record, 'content') ?? ''
  const originalLength = numberField(record, 'originalLength')
  const truncated = record?.truncated === true
  const header = [
    ...pageLines(record),
    ...(record?.readMode === 'text' ? [`Hint: ${INTERACTIVE_PAGE_HINT}`] : []),
    ...(content ? ['Content:'] : []),
  ].join('\n')
  const truncationHint =
    truncated && originalLength !== undefined
      ? `\n\n[Content truncated. Showing ${content.length} of ${originalLength} characters.]`
      : ''
  return `${header ? `${header}\n` : ''}${content}${truncationHint}`
}

function formatSnapshotOutput(output: unknown): string {
  const record = asRecord(output)
  const error = stringField(record, 'error')
  if (error) return [`Error: ${error}`, ...pageLines(record)].join('\n')
  const content = stringField(record, 'content') ?? ''
  const totalLines = numberField(record, 'totalLines') ?? 0
  const shownLines = content ? content.split('\n').length : 0
  const nextCursor = stringField(record, 'nextCursor')
  return [
    ...pageLines(record),
    record?.modal ? 'Snapshot of the open modal dialog; the rest of the page is inert until it closes:' : 'Snapshot:',
    content || '(no elements)',
    ...(record?.restarted
      ? ['[The cursor was for another page, query or scope, so this starts from the first line.]']
      : []),
    ...(nextCursor
      ? [
          `[Showing ${shownLines} of ${totalLines} lines. Pass cursor "${nextCursor}" with the same query and scope to continue.]`,
        ]
      : []),
    ...(record?.truncated
      ? ['[The page has more elements than one snapshot outlines; narrow it with scope or query.]']
      : []),
  ].join('\n')
}

export const readModelOutput = toTextModelOutput(formatReadOutput)
export const snapshotModelOutput = toTextModelOutput(formatSnapshotOutput)
export const jsonModelOutput = toTextModelOutput((output) => JSON.stringify(output))

/**
 * `guide`: the host serves the skill through the tool's own guide command instead of load_skill.
 * Upload is left out of the description when the host does not offer it.
 */
export function describeTool(options: { hasParseLink: boolean; screenshot: boolean; guide?: boolean; upload?: boolean }): string {
  const whenToUse = options.hasParseLink
    ? ' Slower than parse_link: prefer parse_link, and use this when it fails or is incomplete, or for local addresses.'
    : ''
  const screenshot = options.screenshot
    ? '\n- screenshot: capture the visible viewport of url or the current page.'
    : ''
  return `Lumina Chat's built-in browser, shown to the user in the conversation's side panel. Runs page JavaScript, reaches local addresses, and has the user's sign-ins.${whenToUse}
Commands:
- read: return the rendered text of url, or of the current page when url is omitted.
- snapshot: outline the controls, fields, links and structure of url or the current page, each control with a reference such as e12. Use it before interacting; filter with query, focus on a part with scope.
- run: run code, an async function body, on \`page\` from the latest result that has one; returns its status and value. To click, type or scroll, ${options.guide ? 'call the guide command first' : `load the ${BUILT_IN_BROWSER_SKILL_NAME} skill first`}. With download, files the run downloads are saved to this conversation's download folder; their paths come back in the result, to read or copy with file tools.
${[
    options.upload === false ? '' : '- upload: hand local files to target, a file input or the control that opens the file picker, on \`page\`; the site uploads them itself.',
    options.guide ? '- guide: how to click, type, scroll and wait in a page with run. Call it once before interacting.' : '',
    screenshot.replace(/^\n/, ''),
  ].filter(Boolean).join('\n')}
Pages open in tabs of the side panel. Without tab, read${options.screenshot ? ', snapshot and screenshot' : ' and snapshot'} work in your own tab, the latest one opened for you: a url opens one when you have none, never loading in a tab the user opened, and without a url and a tab of your own you read the tab the user is viewing. run, upload and a snapshot cursor act on the tab their page or cursor came from. Pass tab to use another open tab, or newTab with url to open url beside your page, such as to compare pages. Open tabs marks the tab the user is viewing; when the user asks about the page they have open, pass that tab. A conversation keeps at most ${BUILT_IN_BROWSER_MAX_TABS} tabs; the user may close them.
If a page needs sign-in or a check only the user can do, ask them to do it in the side panel, then read again.`
}

/** The tab of a result and the conversation's open tabs, when it has more than one. */
export function tabFields(page: Pick<BuiltInBrowserPageView, 'tab' | 'tabs'>) {
  return {
    ...(page.tab ? { tab: page.tab } : {}),
    ...(page.tabs?.length ? { tabs: page.tabs } : {}),
  }
}

/** The tab an observing command uses. */
export function tabTarget(input: BrowserToolInput) {
  return {
    ...(input.tab ? { tab: input.tab } : {}),
    ...(input.newTab ? { newTab: true } : {}),
  }
}

/** What happened on the page since the previous result, for the model to account for. */
export function pageEvents(page: BuiltInBrowserPageEvents, currentDownloads: BuiltInBrowserDownload[] = []) {
  const downloads = [...(page.downloads ?? []), ...currentDownloads]
  return {
    ...(downloads.length ? { downloads } : {}),
    ...(page.userInteracted ? { note: USER_INTERACTED_NOTE } : {}),
    ...(page.settledOperations?.length ? { settledOperations: page.settledOperations } : {}),
  }
}

export async function snapshotPage(builtInBrowser: BrowserRequester, input: BrowserToolInput, signal?: AbortSignal) {
  const page = await builtInBrowser.request(
    {
      kind: 'snapshot',
      url: input.url,
      ...tabTarget(input),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.maxLength ? { maxChars: input.maxLength } : {}),
    },
    { signal }
  )
  const { totalLines, nextCursor, restarted, modal, truncated, error } = page.snapshot
  return {
    url: page.url,
    title: page.title,
    ...tabFields(page),
    ...(page.page ? { page: page.page } : {}),
    ...pageEvents(page),
    ...(error ? { error } : { content: page.content, totalLines }),
    ...(nextCursor ? { nextCursor } : {}),
    ...(restarted ? { restarted } : {}),
    ...(modal ? { modal } : {}),
    ...(truncated ? { truncated } : {}),
  }
}

export async function readPage(builtInBrowser: BrowserRequester, input: BrowserToolInput, signal?: AbortSignal) {
  const limit = Math.min(Math.max(input.maxLength ?? DEFAULT_READ_MAX_CHARS, 500), 50_000)
  const page = await builtInBrowser.request({ kind: 'read', url: input.url, ...tabTarget(input) }, { signal })
  const content = page.content.trim()
  const shown = content.slice(0, limit)
  return {
    url: page.url,
    title: page.title,
    ...tabFields(page),
    ...(page.page ? { page: page.page } : {}),
    ...pageEvents(page),
    content: shown,
    originalLength: content.length,
    truncated: content.length > shown.length,
    ...(page.readMode === 'text' ? { readMode: page.readMode } : {}),
  }
}

export function originsFromUserText(text: string) {
  return [...new Set((text.match(/(?:https?|wss?):\/\/[^\s<>"'`]+/gi) ?? [])
    .map((url) => browserNetworkOrigin(url)).filter((origin): origin is string => Boolean(origin)))].slice(0, 32)
}

export async function runScript(
  builtInBrowser: BrowserRequester,
  input: BrowserToolInput,
  signal?: AbortSignal,
  originScope?: Extract<BuiltInBrowserRequest, { kind: 'run' }>['originScope']
) {
  if (!input.page || !input.code) {
    return { status: 'not_started', error: 'The run command needs page, from the latest browser result, and code.' }
  }
  signal?.throwIfAborted()
  let page: BuiltInBrowserRunPage
  try {
    page = await builtInBrowser.request(
      { kind: 'run', page: input.page, code: input.code, ...(originScope ? { originScope } : {}), ...(input.download ? { download: true } : {}) },
      { timeoutMs: input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS, signal }
    )
  } catch (error) {
    signal?.throwIfAborted()
    // The browser reports every outcome of a script it handed to the page; a thrown error means it never started.
    return { status: 'not_started', error: error instanceof Error ? error.message : String(error) }
  }
  const result = page.run
  const { operationId, downloads, ...outcome } = result
  return {
    ...outcome,
    // Only an unknown outcome is reported again later, in settledOperations, under this id.
    ...(result.status === 'unknown' ? { operationId } : {}),
    ...(page.page ? { page: page.page } : {}),
    url: page.url,
    ...tabFields(page),
    ...(page.lastNavigation ? { lastNavigation: page.lastNavigation } : {}),
    ...pageEvents(page, downloads),
    ...(result.navigated && !page.page && result.status !== 'not_started'
      ? {
          next: `The page is loading another document. Read it${page.tab ? ` with tab ${page.tab}` : ''}, without a url, before running another script.`,
        }
      : {}),
  }
}


/** The browser tool's input schema, offering `commands`. */
export function browserToolInputSchema(commands: readonly string[]) {
  return validatedToolSchema({
  type: 'object',
  properties: {
    command: { type: 'string', enum: [...commands] },
    url: {
      type: 'string',
      format: 'uri',
      description: 'read/snapshot/screenshot: page to open; omit for the current page.',
    },
    tab: {
      type: 'string',
      description: 'read/snapshot/screenshot: open tab to use, from a result; omit to work in your own tab.',
    },
    newTab: {
      type: 'boolean',
      description: 'read/snapshot/screenshot: open url in a new tab instead of the current one.',
    },
    page: {
      type: 'string',
      description: 'run/upload: page from the latest result that has one.',
    },
    code: {
      type: 'string',
      minLength: 1,
      maxLength: 20_000,
      description: 'run: e.g. return document.title',
    },
    maxLength: {
      type: 'integer',
      minimum: 500,
      maximum: 50_000,
      description: 'read/snapshot: maximum characters.',
    },
    scope: { type: 'string', description: 'snapshot: reference of the part to outline, such as e12.' },
    query: {
      type: 'string',
      description: 'snapshot: keep only lines containing this text, with their containers.',
    },
    cursor: {
      type: 'string',
      description:
        'snapshot: nextCursor of the previous snapshot, with the same query and scope, to continue it on the page it came from.',
    },
    timeoutMs: {
      type: 'integer',
      minimum: 1000,
      maximum: 30_000,
      description: `run: maximum wait in ms, default ${DEFAULT_RUN_TIMEOUT_MS}.`,
    },
    download: {
      type: 'boolean',
      description: "run: save files the script downloads to this conversation's download folder.",
    },
    target: {
      type: 'string',
      minLength: 1,
      description:
        'upload: reference or CSS selector of the file input, or of the control that opens the file picker.',
    },
    files: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      minItems: 1,
      maxItems: BUILT_IN_BROWSER_MAX_UPLOAD_FILES,
      description: 'upload: file paths, absolute or relative to the working directory.',
    },
  },
  required: ['command'],
  additionalProperties: false,
})
}
