import type { ModelMessage } from 'ai'
import type { ChatInferenceBudget, ChatStreamOptions, ModelInterface } from './types'

export async function readBudgetedText(
  model: ModelInterface,
  messages: ModelMessage[],
  options: ChatStreamOptions & { inferenceBudget: ChatInferenceBudget },
  onText?: (text: string) => void
): Promise<string> {
  let text = ''
  for await (const part of model.chatStream(messages, options)) {
    if (part.type === 'text-delta') {
      text += part.text
      onText?.(text)
    }
  }
  options.signal?.throwIfAborted()
  options.inferenceBudget.signal.throwIfAborted()
  return text
}
