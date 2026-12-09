import { describe, expect, it, vi } from 'vitest'
import { newConfigs, settings as defaultSettings } from '../defaults'
import { getModel } from '../providers'
import type { ModelDependencies } from '../types/adapters'
import { subscriptionModels, subscriptionProviderId, subscriptionResponseBody } from './chatgpt-subscription-shared'
import {
  getReasoningControlLevel,
  getReasoningControlOptions,
  getReasoningProviderOptions,
} from '../utils/reasoning-control'

describe('ChatGPT Subscription', () => {
  it('keeps only visible account models and translates advertised reasoning choices', () => {
    const [model] = subscriptionModels({
      models: [
        { slug: 'private', display_name: 'Private', visibility: 'hide' },
        {
          slug: 'test',
          display_name: 'Test',
          visibility: 'list',
          supported_reasoning_levels: [
            { effort: 'none' },
            { effort: 'high' },
            { effort: 'xhigh' },
            { effort: 'unknown' },
          ],
        },
      ],
    })
    expect(model.modelId).toBe('test')
    expect(model.reasoningEfforts).toEqual(['none', 'high', 'xhigh'])
    expect(getReasoningControlOptions(subscriptionProviderId, model).map(({ level }) => level)).toEqual([
      'default',
      'off',
      'high',
      'xhigh',
    ])
    const selected = getReasoningProviderOptions(subscriptionProviderId, model, 'xhigh')
    expect(selected?.openai?.reasoningEffort).toBe('xhigh')
    expect(getReasoningControlLevel(subscriptionProviderId, model, selected)).toBe('xhigh')
    expect(getReasoningProviderOptions(subscriptionProviderId, model, 'medium')).toBeUndefined()
  })

  it('keeps local tool names, arguments, and results intact in stateless streaming', () => {
    const tool = { type: 'function', name: 'lookup', strict: false, parameters: { type: 'object' } }
    const call = { type: 'function_call', name: 'lookup', call_id: 'call_test', arguments: '{}' }
    const result = { type: 'function_call_output', call_id: 'call_test', output: 'answer' }
    const normalized = JSON.parse(
      subscriptionResponseBody(
        JSON.stringify({
          model: 'test',
          stream: false,
          input: [{ role: 'system', content: 'hello' }, call, result],
          tools: [tool],
          previous_response_id: 'resp_test',
          temperature: 0,
        })
      )
    )
    expect(normalized).toEqual({
      model: 'test',
      store: false,
      stream: true,
      tools: [],
      input: [
        { type: 'additional_tools', role: 'developer', tools: [tool] },
        { role: 'developer', content: 'hello' },
        call,
        result,
      ],
    })
  })

  it('rejects hosted tools unavailable to subscription inference', () => {
    expect(() =>
      subscriptionResponseBody(JSON.stringify({ model: 'test', input: [], tools: [{ type: 'tool_search' }] }))
    ).toThrow('unavailable')
  })

  it('uses the local subscription transport and surfaces limits without retrying or using an API key', async () => {
    const request = vi.fn(async () => Response.json({ error: { message: 'Subscription limit' } }, { status: 429 }))
    const dependencies = {
      platformType: 'desktop',
      request: { apiRequest: request },
    } as unknown as ModelDependencies
    const model = getModel(
      { provider: subscriptionProviderId, modelId: 'gpt-6.2-sol' },
      {
        ...defaultSettings(),
        providers: {
          [subscriptionProviderId]: {
            apiKey: 'unexpected-paid-key',
            models: [
              {
                modelId: 'gpt-6.2-sol',
                capabilities: ['tool_use', 'reasoning'],
                reasoningEfforts: ['xhigh'],
              },
            ],
          },
        },
      },
      newConfigs(),
      dependencies
    )
    expect(model.name).toBe('ChatGPT Subscription')
    const stream = model.chatStream([{ role: 'user', content: 'Hello' }], {
      providerOptions: { openai: { reasoningEffort: 'xhigh' } },
    })
    const consume = async () => {
      for await (const _part of stream) {
        /* drain */
      }
    }
    await expect(consume()).rejects.toThrow('ChatGPT plan usage is temporarily limited')
    expect(request).toHaveBeenCalledTimes(1)
    const [call] = (request.mock.calls as unknown as [{ url: string; body: string }][])[0]
    expect(call.url).toBe('https://chatgpt-subscription.invalid/v1/responses')
    expect(call.body).not.toContain('unexpected-paid-key')
    expect(JSON.parse(call.body)).toMatchObject({ store: false, stream: true, reasoning: { effort: 'xhigh' } })
  })
})
