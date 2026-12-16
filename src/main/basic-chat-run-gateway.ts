/**
 * Slice 7j: one main-side gateway in front of the run service, shared by the
 * desktop IPC handlers and the local HTTP API. It owns the strict answer
 * schemas (identity-only payloads), injects the server-derived client id, and
 * builds the durable session list/read bodies the phone page consumes without
 * a renderer window.
 */
import { z } from 'zod'
import { hasPendingSessionGeneration } from '@chatbox/core/generation'
import type { SessionTranscriptCursor } from '@chatbox/core/ports'
import { isActionAvailableInMode, resolveSessionMode } from '@chatbox/core/session/mode-policy'
import { BasicChatApprovalDecisionSchema, type BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatStorage, BasicChatQueueState } from '@shared/basic-chat-runs'
import type { LocalChatResult } from '@shared/local-chat-api'
import { getMessageText } from '@shared/utils/message'
import { stripLegacyVoiceInstruction } from '@shared/voice-mode'
import { getMainBasicChatEventHub } from './basic-chat-event-hub'
import { judgeAnswerIpcSchema } from './basic-chat-judge'
import type { BasicChatRunService } from './basic-chat-run-service'

const sessionIdSchema = z.string().min(1).max(256)

/** Answering a persisted approval carries only the request identity and the decision. */
export const approvalAnswerPayloadSchema = z
  .object({
    sessionId: sessionIdSchema,
    requestId: sessionIdSchema,
    decision: BasicChatApprovalDecisionSchema,
  })
  .strict()

export const approvalSessionIdSchema = sessionIdSchema

export interface MainBasicChatHandle {
  service: BasicChatRunService
  store: BasicChatStorage
}

export interface BasicChatRunGateway {
  create(raw: unknown): Promise<unknown>
  send(raw: unknown): Promise<unknown>
  requestSteer(raw: unknown): Promise<unknown>
  read(raw: unknown): Promise<unknown>
  /** Cancels the active run of a chat session (HTTP holds a chat id, not a run id). */
  cancelSession(sessionId: string): Promise<boolean>
  cancel(raw: unknown): Promise<unknown>
  auxiliary(raw: unknown): Promise<unknown>
  imagePaint(raw: unknown, onProgress?: (event: { operationId: string; image: string }) => void): Promise<unknown>
  compact(raw: unknown): Promise<unknown>
  readQueue(raw: unknown): Promise<unknown>
  removeQueued(raw: unknown): Promise<unknown>
  updateQueued(raw: unknown): Promise<unknown>
  clearQueued(raw: unknown): Promise<unknown>
  resumeQueue(raw: unknown): Promise<unknown>
  migrateQueue(raw: unknown): Promise<unknown>
  readApprovals(raw: unknown): Promise<BasicChatApprovalRequest[]>
  answerApproval(raw: unknown, clientId: string): Promise<unknown>
  judgeStart(raw: unknown): Promise<unknown>
  judgeAnswer(raw: unknown, clientId: string): Promise<unknown>
  judgeRead(raw: unknown): Promise<unknown>
  /** Durable session list body (same shape the renderer served over HTTP). */
  list(params: { cursor?: string; limit?: number }): Promise<LocalChatResult>
  /** Durable chat read body for the phone page, including pending approvals. */
  readChat(params: { chatId: string; cursor?: string; limit?: number }): Promise<LocalChatResult>
  /** True while durable work exists that must keep the app alive with no window. */
  hasPendingWork(): Promise<boolean>
}

export function createBasicChatRunGateway(open: () => Promise<MainBasicChatHandle>): BasicChatRunGateway {
  const withService = async () => (await open()).service
  // Queue mutations publish a "hint" event carrying the projected queue so
  // HTTP/phone subscribers refresh without polling every change.
  const emitQueue = async (raw: unknown) => {
    const hub = getMainBasicChatEventHub()
    const sessionId = (raw as { sessionId?: unknown } | null)?.sessionId
    if (!hub || typeof sessionId !== 'string' || !sessionId) return
    try {
      hub.emit(sessionId, 'queue', await (await withService()).readQueue(sessionId))
    } catch {
      // Event emission is a hint; a failed projection never fails the command.
    }
  }
  return {
    async create(raw) {
      return (await withService()).create(raw)
    },
    async send(raw) {
      const result = await (await withService()).send(raw)
      await emitQueue(raw)
      return result
    },
    async requestSteer(raw) {
      const result = await (await withService()).requestSteer(raw)
      await emitQueue(raw)
      return result
    },
    async read(raw) {
      return (await withService()).read(raw)
    },
    async cancelSession(sessionId) {
      return (await withService()).cancelSession(sessionIdSchema.parse(sessionId))
    },
    async cancel(raw) {
      return (await withService()).cancel(raw)
    },
    async auxiliary(raw) {
      return (await withService()).auxiliary(raw)
    },
    async imagePaint(raw, onProgress) {
      return (await withService()).imagePaint(raw, onProgress)
    },
    async compact(raw) {
      return (await withService()).compact(raw)
    },
    async readQueue(raw) {
      return (await withService()).readQueue(raw)
    },
    async removeQueued(raw) {
      const result = await (await withService()).removeQueued(raw)
      await emitQueue(raw)
      return result
    },
    async updateQueued(raw) {
      const result = await (await withService()).updateQueued(raw)
      await emitQueue(raw)
      return result
    },
    async clearQueued(raw) {
      const result = await (await withService()).clearQueued(raw)
      await emitQueue(raw)
      return result
    },
    async resumeQueue(raw) {
      const result = await (await withService()).resumeQueue(raw)
      await emitQueue(raw)
      return result
    },
    async migrateQueue(raw) {
      const result = await (await withService()).migrateQueue(raw)
      await emitQueue(raw)
      return result
    },
    async readApprovals(raw) {
      const sessionId = approvalSessionIdSchema.parse(raw)
      return (await withService()).readApprovals({ sessionId })
    },
    async answerApproval(raw, clientId) {
      const command = approvalAnswerPayloadSchema.parse(raw)
      const result = await (await withService()).answerApproval({ ...command, clientId })
      await emitQueue(raw)
      return result
    },
    async judgeStart(raw) {
      return (await withService()).judgeStart(raw)
    },
    async judgeAnswer(raw, clientId) {
      const command = judgeAnswerIpcSchema.parse(raw)
      return (await withService()).judgeAnswer({ ...command, clientId })
    },
    async judgeRead(raw) {
      const sessionId = approvalSessionIdSchema.parse(raw)
      return (await withService()).judgeRead({ sessionId })
    },
    async list(params) {
      return listSessionsDurable(open, params)
    },
    async readChat(params) {
      return readChatDurable(open, params)
    },
    async hasPendingWork() {
      const { service } = await open()
      return service.hasPendingWork()
    },
  }
}

// One process-wide gateway installed by the IPC registration when the flag is
// on; the local HTTP dispatch reads it so both transports hit the same owner.
let mainGateway: BasicChatRunGateway | undefined

export function setMainBasicChatGateway(gateway: BasicChatRunGateway | undefined): void {
  mainGateway = gateway
}

export function getMainBasicChatGateway(): BasicChatRunGateway | undefined {
  return mainGateway
}

export function hasMainBasicChatGateway(): boolean {
  return mainGateway !== undefined
}

/** Durable pending work check for the window-all-closed keep-alive. */
export async function mainBasicChatHasPendingWork(): Promise<boolean> {
  const gateway = mainGateway
  if (!gateway) return false
  try {
    return await gateway.hasPendingWork()
  } catch {
    return false
  }
}

async function listSessionsDurable(
  open: () => Promise<MainBasicChatHandle>,
  params: { cursor?: string; limit?: number }
): Promise<LocalChatResult> {
  const { store } = await open()
  const offset = Number(params.cursor || 0)
  if (!Number.isInteger(offset) || offset < 0) {
    return { status: 400, body: { error: 'Invalid chat list cursor' } }
  }
  if (!store.listSessionsMetaPage || !store.listSessionFolders) {
    return { status: 503, body: { error: 'Session list storage is unavailable' } }
  }
  const page = await store.listSessionsMetaPage(offset, params.limit || 50)
  const folders = await store.listSessionFolders()
  return {
    status: 200,
    body: {
      items: page.items
        .filter((session) => session.type === 'chat' || !session.type)
        .map((session) => ({
          id: session.id,
          name: session.name,
          type: session.type,
          // A main-host turn holds the session's generation lock while it runs.
          generating: hasPendingSessionGeneration(session.id),
          lastUsed: session.sortOrder,
          ...(session.folderId ? { folderId: session.folderId } : {}),
        })),
      folders: folders.map((folder) => ({ id: folder.id, name: folder.name })),
      nextCursor: page.nextCursor,
      total: page.total,
    },
  }
}

async function readChatDurable(
  open: () => Promise<MainBasicChatHandle>,
  params: { chatId: string; cursor?: string; limit?: number }
): Promise<LocalChatResult> {
  const { service, store } = await open()
  const sessionId = sessionIdSchema.parse(params.chatId)
  const headerRead = await store.readSessionHeader(sessionId)
  if (!headerRead) return { status: 404, body: { error: 'Conversation not found' } }
  const header = headerRead.header
  if (header.type && header.type !== 'chat') {
    return { status: 400, body: { error: 'Only chat conversations are supported' } }
  }
  if (!store.readSessionTranscriptWindow) {
    return { status: 503, body: { error: 'Transcript storage is unavailable' } }
  }
  let cursor: SessionTranscriptCursor | undefined
  try {
    cursor = params.cursor ? (JSON.parse(params.cursor) as SessionTranscriptCursor) : undefined
  } catch {
    return { status: 400, body: { error: 'Invalid history cursor' } }
  }
  const limit = Math.min(params.limit || 50, 100)
  const readWindow = (revision: number, pageCursor = cursor) =>
    store.readSessionTranscriptWindow!({
      sessionId,
      expectedRevision: revision,
      limit,
      maxBytes: 2 * 1024 * 1024,
      ...(pageCursor ? { cursor: pageCursor } : { origin: 'tail' as const }),
    })
  let page
  try {
    page = await readWindow(cursor?.revision ?? headerRead.revision)
  } catch (error) {
    // Same re-read rule the renderer served: a cursor read races a new message.
    if (!cursor) throw error
    const fresh = await store.readSessionHeader(sessionId)
    if (!fresh || fresh.revision === cursor.revision) throw error
    page = await readWindow(fresh.revision, { ...cursor, revision: fresh.revision })
  }
  const control = store.readSessionGenerationControl
    ? await store.readSessionGenerationControl({ sessionId, activeGenerationMessageIds: [] })
    : null
  const approvals = (await service.readApprovals({ sessionId })).filter((request) => request.status === 'pending')
  const queue: BasicChatQueueState = await service.readQueue(sessionId)
  const settings = header.settings ?? {}
  return {
    status: 200,
    body: {
      id: sessionId,
      name: header.name,
      revision: headerRead.revision,
      generating: Boolean(control?.anyReplyGenerating || (control?.generatingReplyCount ?? 0) > 0),
      steerable: isActionAvailableInMode('steer-queued-message', resolveSessionMode(settings.agentMode?.value)),
      queued: queue.entries.flatMap((entry) =>
        entry.kind === 'message' && !entry.inFlight ? [{ id: entry.id, text: entry.text }] : []
      ),
      waitingForApproval: Boolean(control?.awaitingPauseDecision) || approvals.length > 0,
      compacting: header.basicChatCompaction?.status === 'running',
      approvals,
      messages: (page?.messages ?? [])
        .filter(({ message }) => message.role !== 'system')
        .map(({ message, threadId }) => ({
          id: message.id,
          threadId,
          role: message.role,
          text:
            message.role === 'user'
              ? stripLegacyVoiceInstruction(getMessageText(message, true, false))
              : getMessageText(message, true, false),
          generating: message.generating,
          error: message.error,
          timestamp: message.timestamp,
          model: message.model,
          thinking: message.generating && message.contentParts?.some((part) => part.type === 'reasoning'),
          thinkingEffort: message.thinkingEffort,
          files: message.files?.map((file) => ({ name: file.name })),
          images: (message.contentParts ?? [])
            .filter((part) => part.type === 'image' && typeof part.storageKey === 'string')
            .map((part) => (part.type === 'image' ? part.storageKey : '')),
          ...((message.contentParts ?? []).some((part) => part.type === 'executor-judge')
            ? {
                judge: (message.contentParts ?? [])
                  .filter((part) => part.type === 'executor-judge')
                  .map((part) =>
                    part.type === 'executor-judge'
                      ? {
                          runId: part.runId,
                          mode: part.mode,
                          status: part.status,
                          cycle: part.cycle,
                          maxCycles: part.maxCycles,
                          issues: part.issues,
                          summary: part.summary,
                          error: part.error,
                        }
                      : undefined
                  ),
              }
            : {}),
        })),
      nextCursor: page?.older ? JSON.stringify(page.older) : null,
    },
  }
}
