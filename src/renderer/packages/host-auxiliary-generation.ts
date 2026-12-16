import {
  BASIC_CHAT_RUNS,
  type BasicChatAuxiliaryCommand,
  type BasicChatAuxiliaryContentPart,
  type BasicChatAuxiliaryPurpose,
  type BasicChatAuxiliaryResult,
  type BasicChatAuxiliaryTool,
} from '@shared/basic-chat-runs'
import type {
  CallChatCompletionOptions,
  ChatStreamOptions,
  ModelInterface,
  ModelStreamPart,
} from '@shared/models/types'
import type { MessageContentParts, StreamTextResult } from '@shared/types'
import type { ModelMessage } from 'ai'
import { createModel } from '@/adapters'

export interface HostAuxiliaryOptions {
  purpose: BasicChatAuxiliaryPurpose
  /** Portable tool definitions for structured auxiliary calls. */
  tools?: BasicChatAuxiliaryTool[]
  maxSteps?: number
  /** Provider and model to run on; main has no default selection for every purpose. */
  selection?: { provider: string; modelId: string }
}

/** True when desktop main-host basic chat mediation is active for this window. */
export function mainHostAuxiliaryEnabled(): boolean {
  const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
  return Boolean(desktop?.mainInferenceScheduling && desktop.invoke)
}

function invokeAuxiliary(command: BasicChatAuxiliaryCommand): Promise<BasicChatAuxiliaryResult> {
  const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!desktop?.invoke) throw new Error('Main-host auxiliary generation is unavailable')
  return desktop.invoke(BASIC_CHAT_RUNS.auxiliary, command) as Promise<BasicChatAuxiliaryResult>
}

function cancelAuxiliary(operationId: string): void {
  const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!desktop?.invoke) return
  // Cancellation is best-effort: the operation's own failure path reports the
  // terminal state if the cancel request itself fails.
  void desktop.invoke(BASIC_CHAT_RUNS.cancel, operationId).catch(() => {})
}

/**
 * Map ModelMessage content to the transport shape: plain strings stay strings,
 * text-only arrays keep the pass-3 joined-text contract, and content carrying
 * images (OCR) crosses as portable text/image parts.
 */
function toTransportContent(
  content: ModelMessage['content']
): BasicChatAuxiliaryCommand['messages'][number]['content'] {
  if (typeof content === 'string') return content
  const parts = content
    .map((part): BasicChatAuxiliaryContentPart | null => {
      if (part.type === 'text') return { type: 'text', text: part.text }
      if (part.type === 'image')
        return { type: 'image', image: typeof part.image === 'string' ? part.image : String(part.image) }
      return null
    })
    .filter((part): part is BasicChatAuxiliaryContentPart => part !== null)
  const hasImage = parts.some((part) => part.type === 'image')
  if (!hasImage) return parts.filter((part) => part.type === 'text').map((part) => part.text).join('')
  return parts
}

function toTransportMessages(messages: ModelMessage[]): BasicChatAuxiliaryCommand['messages'] {
  return messages.map((message) => ({
    role: message.role === 'system' ? 'system' : message.role === 'assistant' ? 'assistant' : 'user',
    content: toTransportContent(message.content),
  }))
}

function contentPartsFor(result: BasicChatAuxiliaryResult): MessageContentParts {
  const parts: MessageContentParts = []
  if (result.text) parts.push({ type: 'text', text: result.text, stepIndex: 0 })
  result.toolCalls.forEach((call, index) => {
    parts.push({
      type: 'tool-call',
      state: 'call',
      toolCallId: `auxiliary-${result.id}-${index}`,
      toolName: call.toolName,
      args: call.args,
      stepIndex: 0,
    })
  })
  return parts
}

/**
 * A ModelInterface whose model object lives in the main process. Only portable
 * prompt data and JSON tool schemas cross the boundary; JS callbacks and tool
 * closures (onResultChange, abort signals) stay with the owning renderer.
 */
export class MainHostAuxiliaryModel implements ModelInterface {
  readonly name = 'main-host-auxiliary'
  readonly modelId = 'main-host-auxiliary'

  constructor(private readonly options: HostAuxiliaryOptions) {}

  isSupportVision(): boolean {
    return false
  }

  isSupportToolUse(): boolean {
    return true
  }

  isSupportSystemMessage(): boolean {
    return true
  }

  async chat(messages: ModelMessage[], options: CallChatCompletionOptions = {}): Promise<StreamTextResult> {
    const result = await this.request(messages, options)
    const contentParts = contentPartsFor(result)
    options.onResultChange?.({ contentParts })
    return { contentParts, finishReason: 'stop' }
  }

  async *chatStream(messages: ModelMessage[], options: ChatStreamOptions = {}): AsyncGenerator<ModelStreamPart> {
    const result = await this.request(messages, options)
    yield { type: 'text-start', id: 'auxiliary-text' }
    if (result.text) yield { type: 'text-delta', id: 'auxiliary-text', text: result.text }
    yield { type: 'text-end', id: 'auxiliary-text' }
  }

  normalizeCompletedResponse(contentParts: MessageContentParts): MessageContentParts {
    return contentParts
  }

  async paint(): Promise<string[]> {
    throw new Error('Auxiliary chat models do not paint')
  }

  private async request(
    messages: ModelMessage[],
    options: {
      sessionId?: string
      signal?: AbortSignal
      inferenceBudget?: { signal?: AbortSignal }
    }
  ): Promise<BasicChatAuxiliaryResult> {
    const operationId = crypto.randomUUID()
    const abort = () => cancelAuxiliary(operationId)
    options.signal?.addEventListener('abort', abort, { once: true })
    options.inferenceBudget?.signal?.addEventListener('abort', abort, { once: true })
    try {
      return await invokeAuxiliary({
        operationId,
        purpose: this.options.purpose,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        messages: toTransportMessages(messages),
        ...(this.options.tools?.length ? { tools: this.options.tools } : {}),
        ...(this.options.maxSteps ? { maxSteps: this.options.maxSteps } : {}),
        ...(this.options.selection ? { selection: this.options.selection } : {}),
      })
    } finally {
      options.signal?.removeEventListener('abort', abort)
      options.inferenceBudget?.signal?.removeEventListener('abort', abort)
    }
  }
}

/**
 * Host-aware auxiliary model construction: the named main operation when the
 * desktop main scheduler is active, otherwise the current renderer path.
 */
export async function createHostAwareModel(
  settings: Parameters<typeof createModel>[0],
  options: HostAuxiliaryOptions
): Promise<ModelInterface> {
  if (!mainHostAuxiliaryEnabled()) return createModel(settings)
  const selection =
    options.selection ??
    (settings.provider && settings.modelId ? { provider: settings.provider, modelId: settings.modelId } : undefined)
  return new MainHostAuxiliaryModel({ ...options, ...(selection ? { selection } : {}) })
}
