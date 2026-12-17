import type { ModelInterface } from '@shared/models/types'
import {
  type ConvertToModelMessagesOptions,
  convertToModelMessages,
  type ModelImageResolver,
} from '@shared/services/model-message-converter'
import type { Message } from '@shared/types'
import { sequenceMessages } from '@shared/utils/message'
import { coerceSystemMessagesToFencedUserMessages } from '@shared/utils/system-reminder'

export async function prepareModelMessages(options: {
  messages: Message[]
  model: ModelInterface
  resolveImage: ModelImageResolver
  conversion?: Omit<ConvertToModelMessagesOptions, 'modelSupportVision'>
}) {
  // Same rule as the renderer harness: a system-incapable model receives the
  // standing prompt as a fenced user turn, so `sequenceMessages` keeps the
  // instructions ahead of the request without the injected opening line becoming
  // the conversation's opening for engines that strip <system-reminder> blocks.
  const roleCompatibleMessages = options.model.isSupportSystemMessage()
    ? options.messages
    : coerceSystemMessagesToFencedUserMessages(options.messages)
  const promptMessages = sequenceMessages(roleCompatibleMessages)
  const coreMessages = await convertToModelMessages(promptMessages, options.resolveImage, {
    ...options.conversion,
    modelSupportVision: options.model.isSupportVision(),
  })
  return { coreMessages, promptMessages }
}
