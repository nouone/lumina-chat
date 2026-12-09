import type { ProviderModelInfo } from '../types'

export const subscriptionProviderId = 'chatgpt-subscription'
export const subscriptionTransport = 'https://chatgpt-subscription.invalid/v1'
export const subscriptionLimitMessage =
  'ChatGPT plan usage is temporarily limited. Check ChatGPT Settings → Usage or retry later.'
export const subscriptionUsageUrl = 'https://chatgpt.com/#settings/Usage'
export const subscriptionChannels = {
  status: 'chatgpt-subscription:status',
  signIn: 'chatgpt-subscription:sign-in',
  signOut: 'chatgpt-subscription:sign-out',
} as const

export const subscriptionEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type SubscriptionEffort = (typeof subscriptionEfforts)[number]

export function subscriptionModels(data: { models?: unknown }): ProviderModelInfo[] {
  if (!Array.isArray(data.models)) throw new Error('OpenAI returned an invalid ChatGPT model catalog.')
  return data.models.flatMap((model): ProviderModelInfo[] => {
    if (model?.visibility !== 'list' || typeof model.slug !== 'string' || typeof model.display_name !== 'string')
      return []
    const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : []
    const reasoningEfforts = subscriptionEfforts.filter((effort) =>
      levels.some(
        (level: { effort?: string } | string) => (typeof level === 'string' ? level : level?.effort) === effort
      )
    )
    return [
      {
        modelId: model.slug,
        nickname: model.display_name,
        apiStyle: 'openai-responses',
        type: 'chat',
        reasoningEfforts,
        capabilities: [
          'tool_use',
          ...(reasoningEfforts.length ? ['reasoning' as const] : []),
          ...(Array.isArray(model.input_modalities) && model.input_modalities.includes('image')
            ? ['vision' as const]
            : []),
        ],
        ...(typeof model.context_window === 'number' ? { contextWindow: model.context_window } : {}),
      },
    ]
  })
}

const unsupportedFields = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id',
]

export function subscriptionResponseBody(raw: string): string {
  const body = JSON.parse(raw)
  if (!body || typeof body.model !== 'string' || !Array.isArray(body.input))
    throw new Error('Invalid ChatGPT Responses request.')
  for (const field of unsupportedFields) delete body[field]
  body.store = false
  body.stream = true
  body.input = body.input.map((item: { role?: string }) =>
    item?.role === 'system' ? { ...item, role: 'developer' } : item
  )
  if (Array.isArray(body.tools)) {
    const functions = body.tools.filter((tool: { type: string }) => tool.type === 'function' || tool.type === 'custom')
    const other = body.tools.filter((tool: { type: string }) => tool.type !== 'function' && tool.type !== 'custom')
    if (
      other.some((tool: { type: string }) => !['namespace', 'web_search', 'web_search_preview'].includes(tool.type))
    ) {
      throw new Error('This hosted tool is unavailable for ChatGPT Subscription.')
    }
    body.tools = other
    if (functions.length) body.input.unshift({ type: 'additional_tools', role: 'developer', tools: functions })
  }
  return JSON.stringify(body)
}
