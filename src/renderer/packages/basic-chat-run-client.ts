import {
  BASIC_CHAT_RUNS,
  type BasicChatAuxiliaryCommand,
  type BasicChatAuxiliaryResult,
  type BasicChatCommand,
  type BasicChatCompactionCommand,
  type BasicChatCompactionResult,
  type BasicChatRun,
  type BasicChatSelection,
  type BasicChatSteerCommand,
  type BasicChatSession,
} from '@shared/basic-chat-runs'

/** The caller owns its draft and presentation. Read returns the current host snapshot after reconnect. */
export function createBasicChatRunClient(invoke: (channel: string, payload: unknown) => Promise<unknown>) {
  return {
    create(selection: BasicChatSelection): Promise<BasicChatSession> {
      return invoke(BASIC_CHAT_RUNS.create, selection) as Promise<BasicChatSession>
    },
    async send(command: BasicChatCommand, onAdmitted?: () => void): Promise<BasicChatRun> {
      const run = (await invoke(BASIC_CHAT_RUNS.send, command)) as BasicChatRun
      onAdmitted?.()
      return run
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
  }
}

export function mainBasicChatClient() {
  const host = typeof window === 'undefined' ? undefined : window.electronAPI
  return host?.mainInferenceScheduling
    ? createBasicChatRunClient((channel, payload) => host.invoke(channel, payload))
    : undefined
}
