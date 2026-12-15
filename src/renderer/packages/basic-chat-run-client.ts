import {
  BASIC_CHAT_RUNS,
  type BasicChatApprovalAnswerCommand,
  type BasicChatApprovalAnswerOutcome,
  type BasicChatAuxiliaryCommand,
  type BasicChatAuxiliaryResult,
  type BasicChatCommand,
  type BasicChatCompactionCommand,
  type BasicChatCompactionResult,
  type BasicChatQueueEntryCommand,
  type BasicChatQueueMigrationCommand,
  type BasicChatQueueMigrationResult,
  type BasicChatQueueState,
  type BasicChatRun,
  type BasicChatSendResult,
  type BasicChatUpdateQueuedCommand,
  type BasicChatSelection,
  type BasicChatSteerCommand,
  type BasicChatSession,
} from '@shared/basic-chat-runs'
import type { BasicChatApprovalRequest } from '@shared/basic-chat-approvals'

/** The caller owns its draft and presentation. Read returns the current host snapshot after reconnect. */
export function createBasicChatRunClient(invoke: (channel: string, payload: unknown) => Promise<unknown>) {
  return {
    create(selection: BasicChatSelection): Promise<BasicChatSession> {
      return invoke(BASIC_CHAT_RUNS.create, selection) as Promise<BasicChatSession>
    },
    async send(command: BasicChatCommand, onAdmitted?: () => void): Promise<BasicChatSendResult> {
      const result = (await invoke(BASIC_CHAT_RUNS.send, command)) as BasicChatSendResult
      if ('user' in result) onAdmitted?.()
      return result
    },
    /** Flag a queued message to jump the queue into the running generation. */
    requestSteer(command: BasicChatSteerCommand): Promise<boolean> {
      return invoke(BASIC_CHAT_RUNS.requestSteer, command) as Promise<boolean>
    },
    read(sessionId: string): Promise<BasicChatSession | undefined> {
      return invoke(BASIC_CHAT_RUNS.read, sessionId) as Promise<BasicChatSession | undefined>
    },
    cancel(runId: string): Promise<boolean> {
      return invoke(BASIC_CHAT_RUNS.cancel, runId) as Promise<boolean>
    },
    /** A credential-bearing auxiliary call (auto title, summary, command assessment). */
    auxiliary(command: BasicChatAuxiliaryCommand): Promise<BasicChatAuxiliaryResult> {
      return invoke(BASIC_CHAT_RUNS.auxiliary, command) as Promise<BasicChatAuxiliaryResult>
    },
    /** A compaction run (automatic threshold check, manual summary, generation-time). */
    compact(command: BasicChatCompactionCommand): Promise<BasicChatCompactionResult> {
      return invoke(BASIC_CHAT_RUNS.compact, command) as Promise<BasicChatCompactionResult>
    },
    /** The session's durable queue snapshot (entries in delivery order and pause reason). */
    readQueue(sessionId: string): Promise<BasicChatQueueState> {
      return invoke(BASIC_CHAT_RUNS.readQueue, sessionId) as Promise<BasicChatQueueState>
    },
    removeQueued(command: BasicChatQueueEntryCommand): Promise<BasicChatQueueState> {
      return invoke(BASIC_CHAT_RUNS.removeQueued, command) as Promise<BasicChatQueueState>
    },
    updateQueued(command: BasicChatUpdateQueuedCommand): Promise<BasicChatQueueState> {
      return invoke(BASIC_CHAT_RUNS.updateQueued, command) as Promise<BasicChatQueueState>
    },
    clearQueued(sessionId: string): Promise<BasicChatQueueState> {
      return invoke(BASIC_CHAT_RUNS.clearQueued, sessionId) as Promise<BasicChatQueueState>
    },
    resumeQueue(sessionId: string): Promise<BasicChatQueueState> {
      return invoke(BASIC_CHAT_RUNS.resumeQueue, sessionId) as Promise<BasicChatQueueState>
    },
    /** One-time handoff of a session's renderer-persisted queue to the durable host queue. */
    migrateQueue(command: BasicChatQueueMigrationCommand): Promise<BasicChatQueueMigrationResult> {
      return invoke(BASIC_CHAT_RUNS.migrateQueue, command) as Promise<BasicChatQueueMigrationResult>
    },
    /** The session's persisted approval requests (expiry evaluated by the host on read). */
    readApprovals(sessionId: string): Promise<BasicChatApprovalRequest[]> {
      return invoke(BASIC_CHAT_RUNS.readApprovals, sessionId) as Promise<BasicChatApprovalRequest[]>
    },
    /** Answers a persisted request; only the request identity and the decision cross the wire. */
    answerApproval(command: BasicChatApprovalAnswerCommand): Promise<BasicChatApprovalAnswerOutcome> {
      return invoke(BASIC_CHAT_RUNS.answerApproval, command) as Promise<BasicChatApprovalAnswerOutcome>
    },
  }
}

export function mainBasicChatClient() {
  const host = typeof window === 'undefined' ? undefined : window.electronAPI
  return host?.mainInferenceScheduling
    ? createBasicChatRunClient((channel, payload) => host.invoke(channel, payload))
    : undefined
}
