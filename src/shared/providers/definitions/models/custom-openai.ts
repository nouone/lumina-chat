import { engineTimingExtractor } from '../../../models/utils/engine-timing'
import { withConversationId } from '../../../models/utils/conversation-id'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { extractReasoningMiddleware, wrapLanguageModel } from 'ai'
import AbstractAISDKModel from '../../../models/abstract-ai-sdk'
import { fetchRemoteModels, getOpenAICompatibleProviderOptionsKey } from '../../../models/openai-compatible'
import type { CallChatCompletionOptions } from '../../../models/types'
import { createFetchWithProxy } from '../../../models/utils/fetch-proxy'
import { createOpenAIChatCompletionSseFetch } from '../../../models/utils/openai-chat-sse-termination'
import type { ProviderModelInfo } from '../../../types'
import type { ModelDependencies } from '../../../types/adapters'
import { normalizeOpenAIApiHostAndPath } from '../../../utils/llm_utils'
import { pickOpenAICompatibleReasoningOptions, usesStrataReasoningControl } from '../../../utils/reasoning-control'
import {
  compatibleImageApiHeaders,
  createOpenAICompatibleImageModel,
  getOpenAIImageGenerationOptions,
} from './openai-compatible-image'

interface Options {
  apiKey: string
  apiHost: string
  apiPath: string
  model: ProviderModelInfo
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  stream?: boolean
  useProxy?: boolean
}

type FetchFunction = typeof globalThis.fetch

export default class CustomOpenAI extends AbstractAISDKModel {
  public name = 'Custom OpenAI'

  constructor(
    public options: Options,
    dependencies: ModelDependencies
  ) {
    super(options, dependencies)
    const { apiHost, apiPath } = normalizeOpenAIApiHostAndPath(options)
    this.options = { ...options, apiHost, apiPath }
  }

  protected getCallSettings(options: CallChatCompletionOptions) {
    const effort = options.providerOptions?.openaiCompatible?.reasoningEffort
    const openAICompatibleOptions = usesStrataReasoningControl(this.options.model.providerId, this.options.model)
      ? effort && ['none', 'low', 'medium', 'high'].includes(effort)
        ? { reasoningEffort: effort }
        : undefined
      : pickOpenAICompatibleReasoningOptions(this.options.model.modelId, options.providerOptions)
    return {
      temperature: this.options.temperature,
      topP: this.options.topP,
      maxOutputTokens: this.options.maxOutputTokens,
      stream: this.options.stream,
      providerOptions: openAICompatibleOptions
        ? {
            openaiCompatible: openAICompatibleOptions,
            [getOpenAICompatibleProviderOptionsKey(this.name)]: openAICompatibleOptions,
          }
        : undefined,
    }
  }

  static isSupportTextEmbedding() {
    return true
  }

  protected getProvider(options: CallChatCompletionOptions, fetchFunction?: FetchFunction) {
    return createOpenAICompatible({
      name: this.name,
      metadataExtractor: engineTimingExtractor,
      apiKey: this.options.apiKey,
      baseURL: this.options.apiHost,
      fetch: fetchFunction,
      // Local engines (Lamina) keep one prompt-cache snapshot per conversation
      // and can only reuse it if every request carries the same key. The
      // session id already IS that identity for a chat - it survives
      // compaction, editing, renaming and restarts, and is never derived from
      // message content - so this passes it through instead of inventing one.
      // Rules and rationale: src/shared/models/utils/conversation-id.ts
      // Gated on conversationCacheKey: side tasks (compaction summary, chat
      // naming, OCR, agent-mode suggestion) reuse the session id with a
      // DIFFERENT prompt, and sending the key for those would replace the
      // chat's snapshot and force a full re-prefill on the next real turn.
      // A side run's explicit label wins: it keeps one stable identity for the
      // whole run (Executor-Judge review runs) without joining or replacing
      // the chat's own snapshot. Rules: src/shared/models/utils/conversation-id.ts
      transformRequestBody: (body) =>
        withConversationId(
          body,
          options?.conversationLabel ??
            (options?.conversationCacheKey ? options.sessionId : undefined)
        ),
      headers: this.options.apiHost.includes('openrouter.ai')
        ? {
            'X-Title': 'Chatbox AI',
          }
        : this.options.apiHost.includes('aihubmix.com')
          ? {
              'APP-Code': 'VAFU9221',
            }
          : undefined,
    })
  }

  protected getChatModel(options: CallChatCompletionOptions) {
    const { apiHost, apiPath } = this.options
    const fetch = createOpenAIChatCompletionSseFetch(async (_input, init) =>
      createFetchWithProxy(this.options.useProxy, this.dependencies)(`${apiHost}${apiPath}`, init)
    )
    const provider = this.getProvider(options, fetch)
    return wrapLanguageModel({
      model: provider.languageModel(this.options.model.modelId),
      middleware: extractReasoningMiddleware({ tagName: 'think' }),
    })
  }

  public listModels() {
    return fetchRemoteModels(
      {
        apiHost: this.options.apiHost,
        apiKey: this.options.apiKey,
        useProxy: this.options.useProxy,
      },
      this.dependencies
    )
  }

  protected getImageModel() {
    const modelId = this.options.model.modelId
    if (!modelId) return null
    return createOpenAICompatibleImageModel({
      apiKey: this.options.apiKey,
      apiHost: this.options.apiHost,
      modelId,
      fetch: createFetchWithProxy(this.options.useProxy, this.dependencies),
      headers: compatibleImageApiHeaders(this.options.apiHost),
    })
  }

  protected override getImageGenerationOptions(aspectRatio?: string) {
    return getOpenAIImageGenerationOptions(this.options.model.modelId, aspectRatio)
  }

  protected override getMaxImagesPerGenerationRequest() {
    return 1
  }
}
