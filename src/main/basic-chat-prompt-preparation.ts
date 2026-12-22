import {
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  type MemoryEntry,
  type MemoryScope,
  MemoryService,
  type MemoryToolsPort,
  resolveSessionPromptContextSnapshot,
  SESSION_PROMPT_CONTEXT_SNAPSHOT_VERSION,
  type SessionPromptContextSnapshot,
  type StoredPreferenceList,
} from '@chatbox/core/application/memory'
import type { KeyValueStoragePort, SessionContextBeforeTarget } from '@chatbox/core/ports'
import { buildMemoriesSection } from '@shared/agent-persona/prompt'
import {
  AGENT_SOUL_STORAGE_KEY,
  combineMemoryStateTokens,
  parseCopilotMemoryStateTokens,
} from '@shared/types/agent-persona'
import {
  buildWorkspaceInstructionsPrompt,
  normalizedWorkspaceDirectories,
} from '@shared/workspace-instructions-prompt'
import type { Message, SessionSettings } from '@shared/types'
import { z } from 'zod'
import type { WorkspaceInstructionsResult } from '../shared/types/workspace-instructions'

const SoulRecordSchema = z.object({
  content: z.string().catch(''),
  updatedAt: z.number().catch(0),
})

export interface BasicChatMemoryState {
  /** Effective global memory switch from the admitted settings revision. */
  memoryEnabled?: boolean
  /** Effective global memory state token from the admitted settings revision. */
  memoryStateToken?: string
}

export interface BasicChatPromptPreparationInput {
  session: { id: string; folderId?: string; copilotId?: string }
  /** Authoritative session settings (working directories, frozen snapshot, provider options). */
  settings: SessionSettings
  /** Full active-path conversation, ending with the message being prepared. */
  messages: Message[]
  /** Index of the message being prepared; everything before it is history. */
  targetMsgIx: number
  history?: SessionContextBeforeTarget
  /** Effective global memory state resolved from the admitted settings revision. */
  globalMemoryState?: BasicChatMemoryState
  /** Generation mode; basic chat runs default to the chat mode composition. */
  effectiveAgentMode?: 'on' | 'off'
  /** Platform identity for the agent command contract when capturing. */
  platform?: 'darwin' | 'linux' | 'win32'
  now?: () => number
  /** Late-write fence: called only when the frozen snapshot must be replaced. */
  persist?: (snapshot: SessionPromptContextSnapshot) => Promise<void> | void
}

export interface BasicChatPromptPreparation {
  conversationPrompt?: string
  promptContextSnapshot?: SessionPromptContextSnapshot
  memoryScope: MemoryScope
  memoryEnabled: boolean
  /**
   * Prompt section prepared for this generation: the workspace-instruction
   * section plus the memory section when memories are enabled and present.
   * Empty when nothing needs injecting.
   */
  instructions: string
}

/** The durable persona/memory source a host preparation reads from. */
export interface BasicChatPromptHostRepository {
  /** Live Copilot memory selection: ownership plus the opaque state token. */
  selectCopilotMemory(copilotId: string | undefined): Promise<{ scope: MemoryScope; memoryStateToken: string }>
  listMemoriesForScope(scope: MemoryScope): Promise<MemoryEntry[]>
  /** Durable Soul document content; empty when never written. */
  readSoul(): Promise<string>
  /** Writes for the save_memory / delete_memory tools, against the same main-owned store. */
  memoryWrites?: MemoryToolsPort
}

/**
 * Copilot memory ownership, with the same forgiving parse the core service applies.
 */
const OwnerListSchema = z.array(z.object({ id: z.string(), name: z.string() })).catch([])

/**
 * A preference list that never keeps a value across reads. The host does not own these lists:
 * the renderer's memory UI writes ownership and state tokens while a host-side run is preparing
 * its next turn, so caching the first read would resolve a stale memory scope for the rest of
 * the process lifetime. (Slice 7l: this store is shared with the renderer, unlike the
 * single-owner stores the core service's own mirror is designed for.)
 */
function durablePreferenceList<T>(
  storage: Pick<KeyValueStoragePort, 'get' | 'set'>,
  key: string,
  parse: (value: unknown) => T[]
): StoredPreferenceList<T> {
  let current: T[] | undefined
  const read = async (): Promise<T[]> => {
    current = parse(await storage.get(key))
    return current
  }
  return {
    read,
    reload: read,
    peek: () => current,
    update: async (updater) => {
      const next = updater(await read())
      current = next
      await storage.set(key, next)
    },
  }
}

/**
 * Builds the host repository over one durable key-value store: the core
 * MemoryService owns memory values and Copilot preference resolution, and the
 * Soul record is read from the same store with the renderer's record schema.
 * Since Slice 7l this is the one main-owned memory store the renderer also reads
 * and writes, so a memory saved in the UI is visible to the very next preparation.
 */
export function createBasicChatPromptHostRepository(storage: Pick<KeyValueStoragePort, 'get' | 'set'>): BasicChatPromptHostRepository {
  const memory = new MemoryService({
    storage,
    preferenceLists: {
      owners: durablePreferenceList(storage, COPILOT_MEMORY_OWNERS_STORAGE_KEY, (value) => OwnerListSchema.parse(value)),
      tokens: durablePreferenceList(storage, COPILOT_MEMORY_TOKENS_STORAGE_KEY, parseCopilotMemoryStateTokens),
    },
  })
  return {
    selectCopilotMemory: (copilotId) => memory.livePreferences.select(copilotId),
    listMemoriesForScope: (scope) => memory.listMemoriesForScope(scope),
    memoryWrites: memory,
    readSoul: async () => {
      const record = SoulRecordSchema.safeParse(await storage.get(AGENT_SOUL_STORAGE_KEY))
      return record.success ? record.data.content : ''
    },
  }
}

export interface BasicChatPromptPreparerOptions {
  repository: BasicChatPromptHostRepository
  /** Directory-scoped instruction loader; the main workspace loader by default. */
  loadWorkspaceInstructions?: (directories: string[]) => Promise<WorkspaceInstructionsResult>
}

/**
 * Main-host prompt preparation at the generation seam, mirroring the renderer
 * composition (agent-harness + prompt-context-snapshot + copilotStore): Copilot
 * memory defaults resolve from the durable host repository, workspace
 * instructions load through the host loader, and the frozen snapshot goes
 * through the shared core snapshot logic, so persona identity, directory
 * identity, memory enable/scope, token invalidation and late-write fencing
 * behave exactly as the renderer path.
 */
export class BasicChatPromptPreparer {
  private readonly loadWorkspaceInstructions: (directories: string[]) => Promise<WorkspaceInstructionsResult>

  constructor(private readonly options: BasicChatPromptPreparerOptions) {
    this.loadWorkspaceInstructions =
      options.loadWorkspaceInstructions ?? (async (directories) => ({
        directories,
        files: [],
        skippedDirectoryCount: 0,
        budgetExhausted: false,
      }))
  }

  async prepare(input: BasicChatPromptPreparationInput): Promise<BasicChatPromptPreparation> {
    const { repository } = this.options
    // Live memory selection: a session from a Copilot with its own memory reads
    // and writes that Copilot's list; otherwise the global switch decides.
    const selection = await repository.selectCopilotMemory(input.session.copilotId)
    const memoryScope = selection.scope
    const memoryEnabled =
      memoryScope.type === 'copilot' || (input.globalMemoryState?.memoryEnabled !== false)
    const memoryStateToken = combineMemoryStateTokens(
      selection.memoryStateToken,
      memoryScope.type === 'global' ? (input.globalMemoryState?.memoryStateToken ?? '') : ''
    )
    const now = input.now ?? Date.now
    const platformName = input.platform ?? process.platform

    const promptContextSnapshot = await resolveSessionPromptContextSnapshot(
      {
        effectiveAgentMode: input.effectiveAgentMode ?? 'off',
        memoryEnabled,
        memoryStateToken,
        memoryScope,
        settings: input.settings,
        messages: input.messages,
        targetMsgIx: input.targetMsgIx,
        history: input.history,
        persist: input.persist,
        copilotId: input.session.copilotId,
      },
      {
        listMemoriesForScope: (scope) => repository.listMemoriesForScope(scope),
        capture: (workingDirectories, scope, captureMemoryScope) =>
          this.capture({ workingDirectories, scope, memoryScope: captureMemoryScope, now, platformName }),
        matchesDirectories: (snapshot, workingDirectories) => {
          const directories = normalizedWorkspaceDirectories(workingDirectories)
          return (
            snapshot.workspaceDirectories.length === directories.length &&
            snapshot.workspaceDirectories.every((dir, index) => dir === directories[index])
          )
        },
      }
    )

    // Chat-mode instruction assembly, mirroring the renderer harness: the
    // workspace section is frozen inside the snapshot, or loaded fresh for a
    // snapshot-less turn (instructions reload every turn on the renderer side
    // too); the memory section is appended when memories are enabled and
    // present. No tools are registered for a basic chat run, so tool guidance
    // is off.
    const workspaceSection = promptContextSnapshot
      ? promptContextSnapshot.workspaceInstructions
      : normalizedWorkspaceDirectories(input.settings.workingDirectories).length > 0
        ? buildWorkspaceInstructionsPrompt(
            await this.loadWorkspaceInstructions(normalizedWorkspaceDirectories(input.settings.workingDirectories))
          )
        : ''
    const sections = [
      workspaceSection,
      memoryEnabled && promptContextSnapshot && promptContextSnapshot.memories.length > 0
        ? buildMemoriesSection(promptContextSnapshot.memories, { includeToolGuidance: false })
        : '',
    ].filter((section) => section.length > 0)

    return {
      promptContextSnapshot,
      memoryScope,
      memoryEnabled,
      instructions: sections.length > 0 ? `${sections.join('\n')}\n` : '',
    }
  }

  /** Captures a fresh frozen snapshot from the host repository, matching the renderer capture shape. */
  private async capture(input: {
    workingDirectories: string[] | undefined
    scope: 'chat' | 'agent'
    memoryScope: MemoryScope
    now: () => number
    platformName: string
  }): Promise<SessionPromptContextSnapshot> {
    const { repository } = this.options
    const directories = normalizedWorkspaceDirectories(input.workingDirectories)
    const capturedAt = input.now()
    const [soul, memories, instructions] = await Promise.all([
      repository.readSoul(),
      repository.listMemoriesForScope(input.memoryScope),
      directories.length === 0
        ? Promise.resolve('')
        : this.loadWorkspaceInstructions(directories).then((result) => buildWorkspaceInstructionsPrompt(result)),
    ])
    const desktopCommandContract =
      input.platformName === 'darwin' || input.platformName === 'linux' || input.platformName === 'win32'
    return {
      version: SESSION_PROMPT_CONTEXT_SNAPSHOT_VERSION,
      soul,
      memories,
      ...(input.memoryScope.type === 'copilot'
        ? {
            memoryCopilotId: input.memoryScope.copilotId,
            ...(input.memoryScope.lifecycleToken
              ? { memoryCopilotLifecycleToken: input.memoryScope.lifecycleToken }
              : {}),
          }
        : {}),
      workspaceInstructions: instructions,
      workspaceDirectories: directories,
      capturedAt,
      capturedUtcOffsetMinutes: -new Date(capturedAt).getTimezoneOffset(),
      scope: input.scope,
      ...(input.scope === 'agent'
        ? { agentToolContractVersion: (desktopCommandContract ? 2 : 1) as 1 | 2 }
        : {}),
    }
  }
}