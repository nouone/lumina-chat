import type { SessionAttachmentRagMaintenanceScope } from '@shared/types'
import { ipcMain } from 'electron'
import { SESSION_ATTACHMENT_RAG_LOG_PREFIX } from '../../shared/session-attachment-rag/logging'
import { getLogger } from '../util'
import {
  cleanupOrphanAttachments,
  clearAllSessionAttachments,
  createSessionAttachment,
  deleteMessageAttachments,
  deleteSessionAttachments,
  deleteSingleAttachment,
  getSessionAttachmentDebugSnapshot,
  listSessionAttachmentsByIds,
  purgeCanceledSessionAttachments,
  rebindSessionAttachment,
  retrySessionAttachment,
} from './db'
import {
  listSessionAttachmentViews,
  querySessionAttachments,
  readSessionAttachmentParentBlocks,
  toRendererSessionAttachment,
  toTimestamp,
} from './queries'

const log = getLogger('session-attachment-rag:ipc-handlers')

export function registerSessionAttachmentRagHandlers() {
  ipcMain.handle('session-attachment-rag:create', async (_event, params) => {
    log.debug(
      `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Create attachment task: session=${params.sessionId}, message=${params.messageId}, file="${params.filename}", parser=${params.parserType ?? 'unknown'}`
    )
    const id = await createSessionAttachment(params)
    const attachment = (await listSessionAttachmentsByIds([id]))[0]
    log.debug(
      `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Attachment task created: attachmentId=${id}, status=${attachment?.status}`
    )
    return attachment ? toRendererSessionAttachment(attachment) : undefined
  })

  ipcMain.handle('session-attachment-rag:get-attachments', async (_event, ids: number[]) => {
    return listSessionAttachmentViews(ids ?? [])
  })

  ipcMain.handle('session-attachment-rag:delete-message-attachments', async (_event, messageId: string) => {
    log.info(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Delete message attachments: message=${messageId}`)
    return deleteMessageAttachments(messageId)
  })

  ipcMain.handle('session-attachment-rag:delete-session-attachments', async (_event, sessionId: string) => {
    log.info(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Delete session attachments: session=${sessionId}`)
    return deleteSessionAttachments(sessionId)
  })

  ipcMain.handle(
    'session-attachment-rag:cleanup-orphans',
    async (_event, params: { sessionIds: string[]; messageIds: string[] }) => {
      log.debug(
        `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Cleanup orphan attachments: sessions=${params.sessionIds.length}, messages=${params.messageIds.length}`
      )
      return cleanupOrphanAttachments(params.sessionIds ?? [], params.messageIds ?? [])
    }
  )

  ipcMain.handle('session-attachment-rag:retry', async (_event, attachmentId: number) => {
    log.info(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Retry attachment: attachmentId=${attachmentId}`)
    await retrySessionAttachment(attachmentId)
  })

  ipcMain.handle(
    'session-attachment-rag:rebind',
    async (_event, params: { attachmentId: number; sessionId: string; messageId: string }) => {
      log.debug(
        `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Rebind attachment: attachmentId=${params.attachmentId}, session=${params.sessionId}, message=${params.messageId}`
      )
      await rebindSessionAttachment(params.attachmentId, params.sessionId, params.messageId)
    }
  )

  ipcMain.handle('session-attachment-rag:delete-attachment', async (_event, attachmentId: number) => {
    log.info(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Delete attachment: attachmentId=${attachmentId}`)
    await deleteSingleAttachment(attachmentId)
  })

  ipcMain.handle('session-attachment-rag:get-debug-snapshot', async () => {
    log.debug(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Get debug snapshot`)
    const snapshot = await getSessionAttachmentDebugSnapshot()
    return {
      ...snapshot,
      recentAttachments: snapshot.recentAttachments.map((attachment) => ({
        ...attachment,
        createdAt: toTimestamp(attachment.createdAt),
        processingStartedAt: toTimestamp(attachment.processingStartedAt),
        completedAt: toTimestamp(attachment.completedAt),
      })),
    }
  })

  ipcMain.handle('session-attachment-rag:clear-all', async () => {
    log.info(`${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Clear all session attachment rag data`)
    return clearAllSessionAttachments()
  })

  ipcMain.handle(
    'session-attachment-rag:run-maintenance',
    async (_event, params: SessionAttachmentRagMaintenanceScope) => {
      log.debug(
        `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} [IPC] Run maintenance: sessions=${params.sessionIds.length}, messages=${params.messageIds.length}`
      )
      const canceledPurgedCount = await purgeCanceledSessionAttachments(50)
      const orphanDeletedIds = await cleanupOrphanAttachments(
        params.sessionIds ?? [],
        params.messageIds ?? [],
        params.attachmentReferences ?? []
      )
      return {
        interruptedFailedCount: 0,
        canceledPurgedCount,
        orphanDeletedIds,
      }
    }
  )

  ipcMain.handle(
    'session-attachment-rag:query',
    async (
      _event,
      params: { attachmentIds: number[]; query: string; plan?: import('@shared/types').SessionAttachmentQueryPlan }
    ) => querySessionAttachments(params)
  )

  ipcMain.handle(
    'session-attachment-rag:read-parents',
    async (_event, params: { parentIds: number[]; attachmentIds: number[] } | number[]) =>
      readSessionAttachmentParentBlocks(params)
  )
}
