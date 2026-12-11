import { getAcceptedImageBackgroundTaskResult } from '@shared/image-background-task-result'
import type { Message } from '@shared/types'
import { visitSelectedSessionMessages } from '@/packages/chatbox-cli/session-row-scan'

/** Image generation records a message's image tool calls created (the images shown on those calls). */
export function collectImageRecordIds(message: Pick<Message, 'contentParts'> | undefined): string[] {
  if (!message) return []
  const ids = new Set<string>()
  for (const part of message.contentParts) {
    if (part.type !== 'tool-call' || part.toolName !== 'chatbox_cli') continue
    const recordId = getAcceptedImageBackgroundTaskResult(part.result)?.recordId
    if (recordId) ids.add(recordId)
  }
  return [...ids]
}

/** The message as stored, when the caller did not pass it. */
export async function findSessionMessage(sessionId: string, messageId: string): Promise<Message | undefined> {
  let found: Message | undefined
  await visitSelectedSessionMessages(sessionId, (row) => {
    if (row.message.id !== messageId) return false
    found = row.message
    return true
  })
  return found
}

/**
 * Deletes the generated images of a removed message from the image gallery (Image Creator history),
 * except ones another message of the conversation still shows (a fork keeps its copy).
 */
export async function deleteRemovedMessageImages(sessionId: string, recordIds: string[]): Promise<void> {
  if (recordIds.length === 0) return
  try {
    const remaining = new Set(recordIds)
    await visitSelectedSessionMessages(sessionId, (row) => {
      for (const id of collectImageRecordIds(row.message)) remaining.delete(id)
      return remaining.size === 0
    })
    if (remaining.size === 0) return
    const { deleteRecord } = await import('../imageGenerationStore')
    for (const id of remaining) await deleteRecord(id)
  } catch (error) {
    console.warn('Failed to delete the images of a removed message:', error)
  }
}
