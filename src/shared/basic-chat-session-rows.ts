import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import {
  SessionWriteConflictError,
  type SessionGenerationControlRequest,
  type SessionRepositoryPort,
  type SessionRowStorePort,
  type SessionTranscriptRequest,
} from '@chatbox/core/ports'
import type { SessionCompactionOperation } from '@chatbox/core/ports/session-structure-command'
import type { SessionContextRequest, SessionContextSource } from '@chatbox/core/ports/session-context-source'
import type { SessionHeaderRead } from '@chatbox/core/ports/session-row-repository'
import type { CompactionQueueEntry } from '@chatbox/core/domain/settings/settings-schema'
import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'
import type { BasicChatJudgeReview } from '@shared/basic-chat-judge'
import type { BasicChatCompactionRun, BasicChatQueueEntry, BasicChatRead, BasicChatRun, BasicChatSession, BasicChatStorage } from '@shared/basic-chat-runs'
import type { Message, SessionFolder, SessionMetaPage, SessionSettings } from '@shared/types'

function replyRow(run: BasicChatRun): Message {
  return {
    ...run.reply,
    basicChatRun: {
      id: run.id,
      commandId: run.commandId,
      userId: run.user.id,
      status: run.status,
      ...(run.tainted ? { tainted: true } : {}),
    },
  }
}

/** Operates on the same revision-checked rows the regular transcript reads. */
// Main host owns the generating reply: the renderer's cached copy is not live,
// so its query bridge must apply these updates instead of preserving the cache.
const HOST_OWNED_WRITE = { preserveCachedGeneratingMessages: false } as const

export class BasicChatSessionRows implements BasicChatStorage {
  private readonly service: SessionService

  constructor(
    private readonly repository: SessionRepositoryPort,
    private readonly rows: SessionRowStorePort,
    private readonly events = new SessionEventBus()
  ) {
    this.service = new SessionService(repository, new SessionWriteCoordinator(repository), events, {
      createId: () => crypto.randomUUID(),
    })
  }

  async create(session: BasicChatSession, importing = false): Promise<void> {
    await this.service.initialize()
    const existing = await this.repository.getSessionHeader(session.id)
    if (existing) {
      if (importing && existing.header.basicChatSnapshotImported) {
        const projected = await this.service.writes.reprojectMeta(session.id)
        if (projected?.meta && projected.metaRevision !== null) {
          await this.events.publish({
            type: 'session-meta-projected',
            sessionId: session.id,
            meta: projected.meta,
            revision: projected.metaRevision,
          })
        }
        return
      }
      throw new Error('Session identity already exists')
    }
    const now = Date.now()
    const result = await this.service.writes.create(
      {
        id: session.id,
        name: 'New Chat',
        type: 'chat',
        settings: session.selection,
        ...(session.folderId ? { folderId: session.folderId } : {}),
        ...(session.copilotId ? { copilotId: session.copilotId } : {}),
        ...(importing ? { basicChatSnapshotImported: true as const } : {}),
      },
      session.runs.flatMap((run) => [
        run.user,
        replyRow(
          run.status === 'running' ? { ...run, status: 'interrupted', reply: { ...run.reply, generating: false } } : run
        ),
      ]),
      now,
      now
    )
    if (result.projectionError) throw result.projectionError
    if (result.meta) {
      await this.events.publish({
        type: 'session-created',
        session: result.delta.header,
        record: result.meta,
        revision: result.delta.revision,
      })
    }
  }

  async read(sessionId: string): Promise<BasicChatRead | undefined> {
    await this.service.initialize()
    const context = await this.repository.getSessionContextSource({ sessionId })
    if (!context) return
    const { provider, modelId } = context.header.settings ?? {}
    if ((context.header.type && context.header.type !== 'chat') || !provider || !modelId) return
    const snapshot = await this.rows.readSnapshot(sessionId)
    if (snapshot && snapshot.revision !== context.revision) throw new Error('Session changed while reading')
    const stored = new Map(snapshot?.rows.messages.map((row) => [row.messageId, row.message]))
    // The snapshot carries message rows in IndexedDB primary-key (UUID) order, so
    // `stored` iteration is not chronological. Order the runs by the session's
    // causal path instead, which is the conversation order readers expect.
    const pathRank = new Map((context.pathMessageIds ?? []).map((id, index) => [id, index]))
    const orderedReplies = [...stored.entries()].sort(
      ([left], [right]) =>
        (pathRank.get(left) ?? Number.MAX_SAFE_INTEGER) - (pathRank.get(right) ?? Number.MAX_SAFE_INTEGER)
    )
    const runs: BasicChatRun[] = []
    for (const [, reply] of orderedReplies) {
      const run = reply.basicChatRun
      if (!run) continue
      const user = stored.get(run.userId)
      if (user)
        runs.push({
          id: run.id,
          commandId: run.commandId,
          status: run.status,
          user,
          reply,
          ...(run.tainted ? { tainted: true } : {}),
        })
    }
    return {
      session: {
        id: sessionId,
        selection: { provider, modelId },
        ...(context.header.folderId ? { folderId: context.header.folderId } : {}),
        ...(context.header.copilotId ? { copilotId: context.header.copilotId } : {}),
        compaction: context.header.basicChatCompaction,
        runs,
      },
      revision: context.revision,
      messages: context.candidateMessages,
      settings: context.header.settings ?? {},
    }
  }

  async admit(sessionId: string, run: BasicChatRun, revision: number | null): Promise<void> {
    if (revision === null) throw new Error('Session rows are required for basic chat')
    await this.service.insertMessagesAtRevision(sessionId, [run.user, replyRow(run)], revision)
  }

  async checkpoint(sessionId: string, run: BasicChatRun): Promise<void> {
    await this.service.updateMessage(sessionId, run.reply.id, (current) => {
      if (
        !current ||
        current.basicChatRun?.id !== run.id ||
        current.basicChatRun.status !== 'running' ||
        // A window's Stop can clear `generating` on the row before the run's own
        // final save lands; that final (non-generating) save must still record
        // how the run ended, or the run stays 'running' forever.
        (!current.generating && run.reply.generating !== false)
      ) {
        throw new Error('Basic chat reply is no longer writable')
      }
      return {
        ...current,
        basicChatRun: { ...current.basicChatRun, status: run.status, ...(run.tainted ? { tainted: true } : {}) },
        contentParts: run.reply.contentParts,
        usage: run.reply.usage,
        generating: run.reply.generating,
        error: run.reply.error,
        ...(run.reply.status !== undefined ? { status: run.reply.status } : {}),
        // The row is created at send time; its shown time should be when the reply finished.
        ...(run.reply.generating === false ? { timestamp: Date.now() } : {}),
      }
    }, HOST_OWNED_WRITE)
  }

  /** Fenced settings patch: resolves false when the revision moved since the read. */
  async updateSessionSettings(
    sessionId: string,
    patch: Partial<SessionSettings>,
    revision: number | null
  ): Promise<boolean> {
    await this.service.initialize()
    try {
      await this.service.writes.executeCommand(
        sessionId,
        {
          type: 'header',
          updater: (header) => {
            if (!header) throw new Error('Chat session does not exist')
            return { ...header, settings: { ...header.settings, ...patch } }
          },
        },
        revision === null ? undefined : { expectedRevision: revision }
      )
      return true
    } catch (error) {
      if (error instanceof SessionWriteConflictError) return false
      throw error
    }
  }

  async readSessionHeader(sessionId: string): Promise<SessionHeaderRead | null> {
    await this.service.initialize()
    return this.repository.getSessionHeader(sessionId)
  }

  async readSessionContextSource(request: SessionContextRequest): Promise<SessionContextSource | null> {
    await this.service.initialize()
    return this.repository.getSessionContextSource(request)
  }

  async checkpointCompaction(sessionId: string, run: BasicChatCompactionRun): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        return { ...header, basicChatCompaction: run }
      },
    })
  }

  async commitCompaction(
    sessionId: string,
    operation: SessionCompactionOperation
  ): Promise<{ applied: boolean; revision: number }> {
    await this.service.initialize()
    return this.service.commitSessionCompaction(sessionId, operation)
  }

  async queueCompaction(sessionId: string, entry: CompactionQueueEntry): Promise<void> {
    await this.queueRequest(sessionId, entry)
  }

  async readQueuedCompactions(sessionId: string): Promise<CompactionQueueEntry[]> {
    return (await this.readQueuedRequests(sessionId)).filter(
      (entry): entry is CompactionQueueEntry => entry.kind === 'compaction'
    )
  }

  async removeQueuedCompaction(sessionId: string, entryId: string): Promise<void> {
    await this.removeQueuedRequest(sessionId, entryId)
  }

  /**
   * Header writes here are pure functions of the current header, so a write that
   * lost a race with a streaming turn's own saves is simply recomputed and retried.
   */
  private async executeWithConflictRetry(
    sessionId: string,
    command: Parameters<SessionService['writes']['executeCommand']>[1]
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.service.writes.executeCommand(sessionId, command)
        return
      } catch (error) {
        if (attempt >= 5 || !(error instanceof SessionWriteConflictError)) throw error
      }
    }
  }

  async queueRequest(sessionId: string, entry: BasicChatQueueEntry): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        return { ...header, settings: { ...header.settings, queuedRequests: [...queued, entry] } }
      },
    })
  }

  /**
   * Appends several accepted-while-busy entries in one header write. The
   * migration uses this so a failed write leaves the durable queue unchanged
   * and the renderer's localStorage copy can still be retried cleanly.
   */
  async queueRequests(sessionId: string, entries: BasicChatQueueEntry[]): Promise<void> {
    if (entries.length === 0) return
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        const existing = new Set(queued.map((entry) => entry.id))
        const additions = entries.filter((entry) => !existing.has(entry.id))
        if (additions.length === 0) return header
        return { ...header, settings: { ...header.settings, queuedRequests: [...queued, ...additions] } }
      },
    })
  }

  /**
   * The session's durable accepted-while-busy queue in delivery order. Entries
   * written before the message/compaction unification still live in
   * `queuedCompactionRequests` and are folded in behind the current ones.
   */
  async readQueuedRequests(sessionId: string): Promise<BasicChatQueueEntry[]> {
    await this.service.initialize()
    const read = await this.repository.getSessionHeader(sessionId)
    const settings = read?.header.settings
    return [...(settings?.queuedRequests ?? []), ...(settings?.queuedCompactionRequests ?? [])]
  }

  async replaceQueuedRequest(sessionId: string, entry: BasicChatQueueEntry): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        return {
          ...header,
          settings: {
            ...header.settings,
            queuedRequests: queued.map((current) => (current.id === entry.id ? entry : current)),
          },
        }
      },
    })
  }

  async removeQueuedRequest(sessionId: string, entryId: string): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        const legacy = header.settings?.queuedCompactionRequests ?? []
        return {
          ...header,
          settings: {
            ...header.settings,
            queuedRequests: queued.filter((entry) => entry.id !== entryId),
            queuedCompactionRequests: legacy.filter((entry) => entry.id !== entryId),
          },
        }
      },
    })
  }

  async markQueuedRequestInFlight(sessionId: string, entryId: string, inFlight: boolean): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        return {
          ...header,
          settings: {
            ...header.settings,
            queuedRequests: queued.map((entry) =>
              entry.id === entryId ? { ...entry, inFlight: inFlight || undefined } : entry
            ),
          },
        }
      },
    })
  }

  async setQueuedRequestSteerRequested(sessionId: string, entryId: string, requested: boolean): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        return {
          ...header,
          settings: {
            ...header.settings,
            queuedRequests: queued.map((entry) =>
              entry.id === entryId && entry.kind === 'message'
                ? { ...entry, steerRequested: requested || undefined }
                : entry
            ),
          },
        }
      },
    })
  }

  async clearQueuedSteerRequests(sessionId: string): Promise<void> {
    await this.service.initialize()
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const queued = header.settings?.queuedRequests ?? []
        if (!queued.some((entry) => entry.kind === 'message' && entry.steerRequested && !entry.inFlight)) {
          return header
        }
        return {
          ...header,
          settings: {
            ...header.settings,
            queuedRequests: queued.map((entry) =>
              entry.kind === 'message' && entry.steerRequested && !entry.inFlight
                ? { ...entry, steerRequested: undefined }
                : entry
            ),
          },
        }
      },
    })
  }

  async insertMessageAfter(sessionId: string, message: Message, afterMessageId: string): Promise<void> {
    await this.service.initialize()
    // Fail closed: an unanchored append would reorder the transcript.
    await this.service.insertMessage(sessionId, message, afterMessageId, { requireAnchor: true })
  }

  async splitGeneratingReply(
    sessionId: string,
    split: { prefix: Message; continuation: Message; afterMessageId: string }
  ): Promise<void> {
    await this.service.initialize()
    const result = await this.service.executeStructureCommand(sessionId, {
      action: 'generation-segment-split',
      prefix: split.prefix,
      continuation: split.continuation,
      afterMessageId: split.afterMessageId,
    })
    if (!result?.applied) throw new Error('Generation segment split was not applied')
  }

  async readQueuedSessionIds(): Promise<string[]> {
    await this.service.initialize()
    const ids: string[] = []
    for (const sessionId of await this.rows.listSessionIds()) {
      const settings = (await this.repository.getSessionHeader(sessionId))?.header.settings
      if ((settings?.queuedRequests ?? []).length > 0 || (settings?.queuedCompactionRequests ?? []).length > 0) {
        ids.push(sessionId)
      }
    }
    return ids
  }

  async readApprovalRequests(sessionId: string): Promise<BasicChatApprovalRequest[]> {
    await this.service.initialize()
    const read = await this.repository.getSessionHeader(sessionId)
    return read?.header.settings?.approvalRequests ?? []
  }

  async createApprovalRequest(sessionId: string, request: BasicChatApprovalRequest): Promise<boolean> {
    await this.service.initialize()
    let created = false
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const current = header.settings?.approvalRequests ?? []
        created = !current.some((existing) => existing.requestId === request.requestId)
        if (!created) return header
        return { ...header, settings: { ...header.settings, approvalRequests: [...current, request] } }
      },
    })
    return created
  }

  async updateApprovalRequest(
    sessionId: string,
    requestId: string,
    update: (request: BasicChatApprovalRequest) => BasicChatApprovalRequest | undefined
  ): Promise<{ applied: boolean; request?: BasicChatApprovalRequest }> {
    await this.service.initialize()
    let applied = false
    let updated: BasicChatApprovalRequest | undefined
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        applied = false
        updated = undefined
        const requests = header.settings?.approvalRequests ?? []
        const index = requests.findIndex((request) => request.requestId === requestId)
        if (index < 0) return header
        const next = update(requests[index])
        if (!next || next === requests[index]) return header
        applied = true
        updated = next
        const copy = [...requests]
        copy[index] = next
        return { ...header, settings: { ...header.settings, approvalRequests: copy } }
      },
    })
    return { applied, ...(updated ? { request: updated } : {}) }
  }

  async readJudgeReviews(sessionId: string): Promise<BasicChatJudgeReview[]> {
    await this.service.initialize()
    const read = await this.repository.getSessionHeader(sessionId)
    return read?.header.settings?.judgeReviews ?? []
  }

  async createJudgeReview(sessionId: string, review: BasicChatJudgeReview): Promise<boolean> {
    await this.service.initialize()
    let created = false
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        const current = header.settings?.judgeReviews ?? []
        created = !current.some((existing) => existing.reviewId === review.reviewId)
        if (!created) return header
        return { ...header, settings: { ...header.settings, judgeReviews: [...current, review] } }
      },
    })
    return created
  }

  async updateJudgeReview(
    sessionId: string,
    reviewId: string,
    update: (review: BasicChatJudgeReview) => BasicChatJudgeReview | undefined
  ): Promise<{ applied: boolean; review?: BasicChatJudgeReview }> {
    await this.service.initialize()
    let applied = false
    let updated: BasicChatJudgeReview | undefined
    await this.executeWithConflictRetry(sessionId, {
      type: 'header',
      updater: (header) => {
        if (!header) throw new Error('Chat session does not exist')
        applied = false
        updated = undefined
        const reviews = header.settings?.judgeReviews ?? []
        const index = reviews.findIndex((review) => review.reviewId === reviewId)
        if (index < 0) return header
        const next = update(reviews[index])
        if (!next || next === reviews[index]) return header
        applied = true
        updated = next
        const copy = [...reviews]
        copy[index] = next
        return { ...header, settings: { ...header.settings, judgeReviews: copy } }
      },
    })
    return { applied, ...(updated ? { review: updated } : {}) }
  }

  async readJudgeSessionIds(): Promise<string[]> {
    await this.service.initialize()
    const ids: string[] = []
    for (const sessionId of await this.rows.listSessionIds()) {
      const settings = (await this.repository.getSessionHeader(sessionId))?.header.settings
      if ((settings?.judgeReviews ?? []).length > 0) ids.push(sessionId)
    }
    return ids
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    updater: (message: Message | undefined) => Message
  ): Promise<void> {
    await this.service.initialize()
    // The row service's Message is the persisted core shape; the shared API shape
    // is the same record.
    const bridge = ((current: unknown) => updater(current as Message | undefined)) as Parameters<
      SessionService['updateMessage']
    >[2]
    await this.service.updateMessage(sessionId, messageId, bridge, HOST_OWNED_WRITE)
  }

  async readSessionIds(): Promise<string[]> {
    await this.service.initialize()
    return await this.rows.listSessionIds()
  }

  async listSessionsMetaPage(cursor: number, limit?: number): Promise<SessionMetaPage> {
    return await this.service.listSessionsMetaPage(cursor, limit)
  }

  async listSessionFolders(): Promise<SessionFolder[]> {
    return await this.service.listSessionFolders()
  }

  async readSessionTranscriptWindow(request: SessionTranscriptRequest) {
    return await this.service.readSessionTranscriptWindow(request)
  }

  async readSessionGenerationControl(request: SessionGenerationControlRequest) {
    return await this.service.readSessionGenerationControl(request)
  }

  async readApprovalSessionIds(): Promise<string[]> {
    await this.service.initialize()
    const ids: string[] = []
    for (const sessionId of await this.rows.listSessionIds()) {
      const settings = (await this.repository.getSessionHeader(sessionId))?.header.settings
      if ((settings?.approvalRequests ?? []).length > 0) ids.push(sessionId)
    }
    return ids
  }

  async recover(): Promise<void> {
    await this.service.initialize()
    for (const sessionId of await this.rows.listSessionIds()) {
      const run = (await this.repository.getSessionHeader(sessionId))?.header.basicChatCompaction
      if (run?.status === 'running') {
        await this.checkpointCompaction(sessionId, {
          ...run,
          updatedAt: Date.now(),
          status: 'failed',
          error: 'Compaction interrupted',
          streamingText: '',
        })
      }
    }
    for (const { sessionId, messageId } of await this.rows.findMessagesByStatus('generating')) {
      const source = await this.repository.readSessionMessages({ sessionId, messageIds: [messageId] })
      const previous = source?.messages[0]
      const metadata = previous?.basicChatRun
      if (!source || metadata?.status !== 'running') continue
      await this.service.updateMessage(sessionId, messageId, (current) => {
        if (!current) throw new Error('Basic chat reply no longer exists')
        if (current.basicChatRun?.id !== metadata.id || current.basicChatRun.status !== 'running') return current
        return { ...current, generating: false, basicChatRun: { ...metadata, status: 'interrupted' } }
      })
    }
  }
}
