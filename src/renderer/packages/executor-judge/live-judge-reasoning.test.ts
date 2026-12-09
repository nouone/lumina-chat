/**
 * Live harness (opt-in): the Judge reasoning chain against the REAL Lamina
 * engine, through the app's real transport (CustomOpenAI + AI SDK streaming).
 *
 * Enabled only with RUN_EJ_LIVE_LAMINA=1; the default sweep skips it.
 * External state touched: one or two inference requests on localhost:8080.
 *
 * Verifies:
 *   1. the Judge's reasoning provider options (what resolveJudgeReasoning
 *      produces for a Strata-model Judge) leave through the real compatible
 *      SDK as the body parameter `reasoning_effort` on a streamed request,
 *   2. the engine answers (live behavior), and
 *   3. an unconfigured run sends NO reasoning parameter (the Executor side's
 *      shape stays byte-identical to before this feature).
 */

import CustomOpenAI from '@shared/providers/definitions/models/custom-openai'
import type { ModelDependencies } from '@shared/types/adapters'
import { getReasoningProviderOptions } from '@shared/utils/reasoning-control'
import type { SentryScope } from '@shared/utils/sentry_adapter'
import type { ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'

const LIVE = process.env.RUN_EJ_LIVE_LAMINA === '1'
const LAMINA = process.env.EJ_LAMINA_BASE ?? 'http://localhost:8080'
const MODEL_ID = process.env.EJ_LAMINA_MODEL ?? 'AnyModel'

// The live Lamina provider is a custom OpenAI-compatible provider whose model
// opts into the Strata reasoning control (the same shape the app stores).
const LAMINA_PROVIDER = process.env.EJ_LAMINA_PROVIDER ?? 'custom-provider-live'
const JUDGE_MODEL_INFO = {
  modelId: MODEL_ID,
  type: 'chat' as const,
  providerId: LAMINA_PROVIDER,
  reasoningControl: 'strata' as const,
}

interface CapturedRequest {
  url: string
  body: Record<string, unknown>
}

function createLiveDependencies(captured: CapturedRequest[]): ModelDependencies {
  return {
    request: {
      apiRequest: async (params: { url: string; method?: string; body?: string }) => {
        captured.push({
          url: params.url,
          body: params.body ? (JSON.parse(params.body) as Record<string, unknown>) : {},
        })
        return globalThis.fetch(params.url, {
          method: params.method ?? 'POST',
          body: params.body,
        })
      },
      fetchWithOptions: (async () => {
        throw new Error('unused')
      }) as ModelDependencies['request']['fetchWithOptions'],
    },
    storage: {
      saveImage: (async () => {}) as never,
      getImage: (async () => undefined) as never,
    },
    sentry: {
      captureException: () => {},
      withScope: ((callback: (scope: SentryScope) => void) =>
        callback({
          setTag: () => {},
          setExtra: () => {},
        })) as never,
    },
    getRemoteConfig: (() => ({})) as never,
    platformType: 'desktop',
  }
}

/** Drain one judge-style chatStream, returning the reply text. */
async function drainJudgeRequest(
  model: CustomOpenAI,
  label: string,
  providerOptions: ReturnType<typeof getReasoningProviderOptions>
): Promise<string> {
  const messages: ModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] }]
  let text = ''
  const stream = model.chatStream(messages, {
    conversationCacheKey: false,
    conversationLabel: label,
    providerOptions,
  } as Parameters<CustomOpenAI['chatStream']>[1])
  for await (const part of stream as AsyncIterable<{ type: string; text?: string }>) {
    if (part.type === 'text-delta') text += part.text ?? ''
  }
  return text
}

const describeLive = LIVE ? describe : describe.skip
const itLive = LIVE ? it : it.skip

describeLive('live Judge reasoning against Lamina', () => {
  itLive(
    'sends reasoning_effort for the configured Judge and nothing for the unconfigured one',
    async () => {
      const captured: CapturedRequest[] = []
      const dependencies = createLiveDependencies(captured)
      const judge = new CustomOpenAI(
        {
          apiKey: 'local',
          apiHost: LAMINA,
          apiPath: '/v1/chat/completions',
          model: JUDGE_MODEL_INFO,
          stream: true,
        },
        dependencies
      )

      // What resolveJudgeReasoning produces for a Strata-model Judge at Medium.
      const mediumOptions = getReasoningProviderOptions(LAMINA_PROVIDER, JUDGE_MODEL_INFO, 'medium', undefined)
      expect(mediumOptions).toEqual({ openaiCompatible: { reasoningEffort: 'medium' } })

      const reply = await drainJudgeRequest(judge, 'ejlive01', mediumOptions)
      expect(reply.trim()).toContain('OK')

      expect(captured.length).toBe(1)
      expect(captured[0].url).toContain('/chat/completions')
      expect(captured[0].body.reasoning_effort).toBe('medium')
      expect(captured[0].body).not.toHaveProperty('reasoningEffort')
      // Run identity rides along like every side request.
      expect(captured[0].body.lamina_conversation_id).toBe('ejlive01')

      // The unconfigured shape (Executor side / 'default' level): no
      // reasoning parameter at all.
      const baselineReply = await drainJudgeRequest(judge, 'ejlive02', undefined)
      expect(baselineReply.trim()).toContain('OK')
      expect(captured.length).toBe(2)
      expect(captured[1].body).not.toHaveProperty('reasoning_effort')
    },
    240_000
  )
})
