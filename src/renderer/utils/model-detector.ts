import { normalizeOpenAIApiHostAndPath } from '@shared/utils/llm_utils'
import type { ConversationCacheCapabilities, ProviderModelInfo, Settings } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'

/**
 * Capability discovery for an OpenAI-compatible server.
 *
 * llama.cpp and Lamina both serve `GET /props` from the SERVER ROOT (not under
 * /v1), and it is the only place either engine states its limits outright:
 *   - default_generation_settings.n_ctx   -> total context window
 *   - chat_template_caps                  -> tools / system role / reasoning effort
 *   - modalities                          -> vision
 *   - capabilities.conversation_cache     -> cache mode, deletion, naming (Lamina)
 *   - build_info                          -> which engine answered
 *
 * Anything the server does not state is left alone rather than guessed, so a
 * model-specific chat-template parse never becomes a hidden capability table.
 * `GET /v1/models` is the fallback when /props is absent; these engines still
 * report n_ctx and input_modalities there, just less of it.
 *
 * Neither engine advertises a maximum output size (n_predict is a per-request
 * default, and -1 means "run to the context limit"), so maxOutput is never
 * written here.
 */

export type DetectedField = 'contextWindow' | 'vision' | 'tool_use' | 'reasoningEffort' | 'conversationCache'

export interface ModelDetectionPatch {
  contextWindow?: number
  capabilities?: ProviderModelInfo['capabilities']
  reasoningControl?: ProviderModelInfo['reasoningControl']
  conversationCache?: ConversationCacheCapabilities
}

export interface ModelDetectionResult {
  /** Which endpoint supplied the metadata. */
  source: 'props' | 'models'
  /** Server-reported build, e.g. "Lamina 0.4". */
  engine?: string
  /** Settings the detection actually wrote into the form. Everything else on
   *  the model record was left exactly as the user had it. */
  applied: DetectedField[]
  /** The patch to merge onto the model record. */
  patch: ModelDetectionPatch
}

export interface DetectModelOptions {
  providerId: string
  modelId: string
  settings: Settings
  dependencies: ModelDependencies
  signal?: AbortSignal
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
  return undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * The engine root, from the configured apiHost. `/props` lives one level above
 * the OpenAI-compatible path, so keep only scheme+authority.
 */
export function serverRootOrigin(apiHost: string): string | undefined {
  try {
    const url = new URL(apiHost)
    return `${url.protocol}//${url.host}`
  } catch {
    return undefined
  }
}

function parseConversationCache(value: unknown): ConversationCacheCapabilities | undefined {
  const cache = asRecord(value)
  if (!cache) return undefined
  const supported = readBoolean(cache.supported)
  if (supported === undefined) return undefined
  const result: ConversationCacheCapabilities = { supported }
  // `mode` stays a free-form string: a new engine-side strategy must not
  // require a client release to be recorded.
  if (typeof cache.mode === 'string' && cache.mode) result.mode = cache.mode
  const deletion = readBoolean(cache.deletion)
  if (deletion !== undefined) result.deletion = deletion
  const naming = readBoolean(cache.naming)
  if (naming !== undefined) result.naming = naming
  return result
}

/**
 * Parse a llama.cpp / Lamina `/props` body. Only explicit advertisements are
 * read; a field the server never mentions is left out of the patch entirely.
 */
export function parseProps(props: unknown): { patch: ModelDetectionPatch; applied: DetectedField[]; engine?: string } {
  const root = asRecord(props)
  const patch: ModelDetectionPatch = {}
  const applied: DetectedField[] = []
  const capabilities: NonNullable<ProviderModelInfo['capabilities']> = []

  const generation = asRecord(root?.default_generation_settings)
  const contextWindow = readPositiveInt(generation?.n_ctx)
  if (contextWindow) {
    patch.contextWindow = contextWindow
    applied.push('contextWindow')
  }

  const modalities = asRecord(root?.modalities)
  const vision = readBoolean(modalities?.vision)
  if (vision !== undefined) {
    if (vision) capabilities.push('vision')
    applied.push('vision')
  }

  const templateCaps = asRecord(root?.chat_template_caps)
  const toolUse = readBoolean(templateCaps?.supports_tools) ?? readBoolean(templateCaps?.supports_tool_calls)
  if (toolUse !== undefined) {
    if (toolUse) capabilities.push('tool_use')
    applied.push('tool_use')
  }

  // A template that accepts reasoning_effort can be driven from the thinking
  // selector; one that only ever emits reasoning blocks cannot. Only the explicit
  // flag is trusted, so no template text is scanned for effort vocabularies.
  const reasoningEffort = readBoolean(templateCaps?.supports_reasoning_effort)
  if (reasoningEffort !== undefined) {
    if (reasoningEffort) {
      capabilities.push('reasoning')
      patch.reasoningControl = 'strata'
    }
    applied.push('reasoningEffort')
  }

  const conversationCache = parseConversationCache(asRecord(root?.capabilities)?.conversation_cache)
  if (conversationCache) {
    patch.conversationCache = conversationCache
    applied.push('conversationCache')
  }

  if (capabilities.length) patch.capabilities = capabilities

  const engine = typeof root?.build_info === 'string' ? root.build_info : undefined
  return { patch, applied, engine }
}

/**
 * Map a `/v1/models` entry onto the same patch shape. Used when the server has
 * no /props; llama.cpp and Lamina report n_ctx under `meta` and modalities under
 * `architecture`.
 */
export function parseModelEntry(entry: unknown): { patch: ModelDetectionPatch; applied: DetectedField[] } {
  const record = asRecord(entry)
  const patch: ModelDetectionPatch = {}
  const applied: DetectedField[] = []
  const capabilities: NonNullable<ProviderModelInfo['capabilities']> = []

  const contextWindow = readPositiveInt(asRecord(record?.meta)?.n_ctx) ?? readPositiveInt(record?.context_length)
  if (contextWindow) {
    patch.contextWindow = contextWindow
    applied.push('contextWindow')
  }

  const inputModalities = asRecord(record?.architecture)?.input_modalities
  if (Array.isArray(inputModalities)) {
    if (inputModalities.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')) {
      capabilities.push('vision')
    }
    applied.push('vision')
  }

  const supported = record?.supported_parameters
  if (Array.isArray(supported)) {
    const names = supported.filter((s): s is string => typeof s === 'string')
    if (names.includes('tools')) {
      capabilities.push('tool_use')
      applied.push('tool_use')
    }
    if (names.includes('reasoning_effort')) {
      capabilities.push('reasoning')
      patch.reasoningControl = 'strata'
      applied.push('reasoningEffort')
    }
  }

  if (capabilities.length) patch.capabilities = capabilities
  return { patch, applied }
}

/**
 * Detection only ever adds: a box the user ticked stays ticked, and a stored
 * value survives a server that does not advertise the field.
 */
export function mergeDetectionPatch(
  patch: ModelDetectionPatch,
  existing?: Pick<ProviderModelInfo, 'capabilities' | 'reasoningControl' | 'conversationCache'>
): ModelDetectionPatch {
  const merged: ModelDetectionPatch = { ...patch }
  if (patch.capabilities) {
    const next = new Set<NonNullable<ProviderModelInfo['capabilities']>[number]>(existing?.capabilities || [])
    for (const capability of patch.capabilities) next.add(capability)
    merged.capabilities = Array.from(next)
  }
  if (!patch.reasoningControl && existing?.reasoningControl) {
    merged.reasoningControl = existing.reasoningControl
  }
  if (!patch.conversationCache && existing?.conversationCache) {
    merged.conversationCache = existing.conversationCache
  }
  return merged
}

async function getJson(
  url: string,
  apiKey: string,
  useProxy: boolean | undefined,
  dependencies: ModelDependencies,
  signal?: AbortSignal
): Promise<unknown | undefined> {
  const response = await dependencies.request.apiRequest({
    url,
    method: 'GET',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
    useProxy,
    retry: 0,
    signal,
  })
  if (!response.ok) return undefined
  const text = await response.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function detectModelCapabilities(options: DetectModelOptions): Promise<ModelDetectionResult> {
  const { providerId, modelId, settings, dependencies, signal } = options

  const providerSettings = settings.providers?.[providerId]
  const baseInfo = settings.customProviders?.find((item) => item.id === providerId)
  const apiHost = providerSettings?.apiHost || baseInfo?.defaultSettings?.apiHost
  if (!apiHost) {
    throw new Error('No API host configured for this provider.')
  }

  const { apiHost: v1Host } = normalizeOpenAIApiHostAndPath({
    apiHost,
    apiPath: providerSettings?.apiPath,
  })
  const origin = serverRootOrigin(v1Host)
  if (!origin) {
    throw new Error(`Could not resolve a server root from "${apiHost}".`)
  }

  const apiKey = providerSettings?.apiKey || ''
  const useProxy = providerSettings?.useProxy
  const existing = (providerSettings?.models || []).find((item) => item.modelId === modelId)

  let patch: ModelDetectionPatch = {}
  let applied: DetectedField[] = []
  let engine: string | undefined
  let source: ModelDetectionResult['source'] = 'props'

  try {
    const props = await getJson(`${origin}/props`, apiKey, useProxy, dependencies, signal)
    if (props) {
      const parsed = parseProps(props)
      patch = parsed.patch
      applied = parsed.applied
      engine = parsed.engine
    }
  } catch {
    // /props unsupported (404, HTML error page, or unreachable) falls back to /v1/models.
  }

  if (!applied.length) {
    source = 'models'
    const models = asRecord(await getJson(`${v1Host}/models`, apiKey, useProxy, dependencies, signal))
    const data = Array.isArray(models?.data) ? models.data : []
    const entry = data.find((item) => asRecord(item)?.id === modelId)
    if (entry) {
      const parsed = parseModelEntry(entry)
      patch = parsed.patch
      applied = parsed.applied
    }
  }

  return {
    source,
    engine,
    applied,
    patch: mergeDetectionPatch(patch, existing),
  }
}

// Reuses the labels the dialog already shows for these settings, so the summary
// reads as the same vocabulary the user edits.
const FIELD_LABEL_KEY: Record<DetectedField, string> = {
  contextWindow: 'Context Window',
  vision: 'Vision',
  tool_use: 'Tool use',
  reasoningEffort: 'Thinking Effort',
  conversationCache: 'Conversation cache',
}

/** Human-readable form of the discovered cache support, for the dialog. */
export function describeConversationCache(
  cache: ConversationCacheCapabilities,
  t: (key: string) => string
): string {
  if (!cache.supported) return t('Not supported')
  const parts = [cache.mode || t('Supported')]
  if (cache.naming !== undefined) parts.push(cache.naming ? t('Naming') : t('No naming'))
  if (cache.deletion !== undefined) parts.push(cache.deletion ? t('Deletion') : t('No deletion'))
  return parts.join(' · ')
}

/** One-line summary for the dialog. */
export function describeDetection(result: ModelDetectionResult, t: (key: string) => string): string {
  const endpoint = result.source === 'props' ? '/props' : '/v1/models'
  if (!result.applied.length) return t('No capabilities advertised by this server.')
  const fields = result.applied.map((field) => t(FIELD_LABEL_KEY[field])).join(', ')
  return `${fields} · ${endpoint}${result.engine ? ` · ${result.engine}` : ''}`
}
