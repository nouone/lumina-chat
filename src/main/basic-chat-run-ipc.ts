import {
  BASIC_CHAT_RUNS,
  basicChatApprovalMirror,
  basicChatCompactionMirror,
  basicChatImagePaintProgress,
  basicChatJudgeMirror,
  basicChatRunMirror,
  basicChatToolProgress,
  basicChatReplyStream,
  basicChatKnowledgeBases,
  basicChatVisibleSession,
} from '@shared/basic-chat-runs'
import { z } from 'zod'
import { SessionFolderSchema } from '@shared/types'
import { resolveConversationPrompt } from '@shared/prompts/project-prompt'
import type { KeyValueStoragePort } from '@chatbox/core/ports'
import type { BasicChatStorage } from '@shared/basic-chat-runs'
import { resolveProviderConcurrency } from '@shared/inference/provider-concurrency'
import { sessionRetrievalAttachmentIds } from '@shared/session-attachment-rag/attachment-rag-tools'
import { app, ipcMain, type WebContents } from 'electron'
import { createModel } from './adapters'
import { createBasicChatInferenceReservation } from './basic-chat-inference-reservation'
import { createMemoryTools } from '@chatbox/core/application/memory'
import { createKnowledgeBaseToolSet } from '@shared/tools/knowledge-base-toolset'
import { mainKnowledgeBaseToolPort } from './knowledge-base/tool-port'
import { mainHostBrowserFor } from './built-in-browser'
import { BasicChatPromptPreparer, createBasicChatPromptHostRepository } from './basic-chat-prompt-preparation'
import { BasicChatRunService, setBasicChatStepTrace } from './basic-chat-run-service'
import { openBasicChatStorage } from './basic-chat-session-storage'
import { inferenceScheduler, mainInferenceSchedulingEnabled } from './inference-scheduling'
import { getDefaultRerankModelString } from './rag-default-models'
import { createScheduledTasksToolSet } from './scheduled-tasks-tool'
import { getTaskScheduler, listSavedAssistants } from './scheduled-tasks-host'
import type { ApprovalNotifier } from './approval-notification'
import { BasicChatEventHub, setMainBasicChatEventHub } from './basic-chat-event-hub'
import {
  createBasicChatRunGateway,
  setMainBasicChatGateway,
  type MainBasicChatHandle,
} from './basic-chat-run-gateway'
import {
  executeMainHostTool,
  mainHostCheckFileVersion,
  mainHostFileMutationAdmission,
  mainHostResolveCommandRetry,
  type MainHostAttachmentRagOptions,
  type MainHostSkillsOptions,
  type MainHostSandboxCodeOptions,
} from './main-host-tool-executor'
import type { MainMcpRuntime } from './mcp/mcp-runtime'
import { MainPtcHost } from './ptc/main-ptc-host'
import { createPtcSupervisor } from './sandbox/ptc-ipc'
import type { PtcSupervisor } from './sandbox/ptc-supervisor'
import { effectiveSafetyLists } from './safety-list-settings'
import { installSkillFromSandbox } from './skills/installer'
import { invalidateSkillCache, loadSkillByName, notifySkillsChanged } from './skills/skill-catalog'
import { desktopSettings, store } from './store-node'
import { getLogger } from './util'
import { mainMemoryStorage } from './memory-store'
import { loadWorkspaceInstructions } from './workspace-instructions'

// The desktop main frame is the one IPC client; the gateway's identity-only
// answer payloads stay service-owned.
const APPROVAL_CLIENT_ID = 'desktop-main-window'

/** Main-owned web-tool configuration: the configured search provider and effective blocked sites. */
function mainHostWebTools() {
  const webSearch = desktopSettings.readForOperation().settings.extension.webSearch
  return {
    settings: {
      provider: webSearch.provider,
      ...(webSearch.tavilyApiKey ? { tavilyApiKey: webSearch.tavilyApiKey } : {}),
      ...(webSearch.bochaApiKey ? { bochaApiKey: webSearch.bochaApiKey } : {}),
      ...(webSearch.queritApiKey ? { queritApiKey: webSearch.queritApiKey } : {}),
      ...(webSearch.queritMaxResults !== undefined ? { queritMaxResults: webSearch.queritMaxResults } : {}),
      ...(webSearch.queritTimeRange !== undefined ? { queritTimeRange: webSearch.queritTimeRange } : {}),
      ...(webSearch.searxngBaseUrl ? { searxngBaseUrl: webSearch.searxngBaseUrl } : {}),
    },
    blockedSites: effectiveSafetyLists().blockedSites,
    managedPageFetch: process.env.VITE_RUN_HISTORY === '1',
  }
}

/**
 * Main-owned skills service (Slice 7k pass 2): the same catalog and sandbox installer the
 * skills IPC handlers use, plus the renderer tool's auto-enable step committed through the
 * desktop settings authority so the renderer reloads its mirror on the change push.
 */
function mainHostSkills(): MainHostSkillsOptions {
  return {
    enabledSkillNames: () => desktopSettings.readForOperation().settings.skills?.enabledSkillNames ?? [],
    load: (name) => loadSkillByName(name),
    install: ({ sandboxPath, sessionId, sourceInfo }) =>
      installSkillFromSandbox(sandboxPath, sessionId, sourceInfo),
    onInstalled: (skillName) => {
      invalidateSkillCache()
      notifySkillsChanged()
      try {
        const { epoch, revision, settings } = desktopSettings.read()
        const skills = settings.skills ?? { enabledSkillNames: [], translationEnabled: true, builtinDefaultsInitialized: false, appliedDefaultBuiltinSkillNames: [] }
        if (skills.enabledSkillNames.includes(skillName)) return
        desktopSettings.commit({
          operation: 'replace',
          expected: { epoch, revision },
          settings: { ...settings, skills: { ...skills, enabledSkillNames: [...skills.enabledSkillNames, skillName] } },
        })
      } catch (error) {
        logSkillsInstall(error)
      }
    },
  }
}

function logSkillsInstall(error: unknown): void {
  getLogger('basic-chat-runs').error('Could not auto-enable the installed skill', error)
}

/**
 * Main-owned session-attachment retrieval (Slice 7k pass 3): the same main-side query
 * functions the RAG IPC handlers expose, plus the renderer's offer gate — the retrieval-mode
 * attachment ids referenced by the session's durable messages. The query module is imported
 * lazily because the RAG database resolves on-disk paths when the module loads.
 */
function mainHostAttachmentRag(
  storage: Pick<BasicChatStorage, 'read'>
): MainHostAttachmentRagOptions {
  const queries = () => import('./session-attachment-rag/queries.js')
  return {
    attachmentIds: async (sessionId) => {
      const read = await storage.read(sessionId)
      return sessionRetrievalAttachmentIds(read?.messages ?? [])
    },
    getAttachments: async (attachmentIds) =>
      (await queries()).listSessionAttachmentViews([...attachmentIds]),
    query: async (params) => (await queries()).querySessionAttachments(params),
    readParents: async (params) => (await queries()).readSessionAttachmentParentBlocks(params),
    // Same first preference as the renderer: the configured default rerank model. The
    // renderer's fallback (the chatbox-ai remote session-rag capability) is a renderer
    // HTTP call, so a main-owned run falls back to no rerank instead.
    rerankModel: () => getDefaultRerankModelString(desktopSettings.readForOperation().settings),
  }
}

/**
 * Main-owned session sandbox (Slice 7k pass 4): desktop main always uses the local
 * sandbox, so create_download persists through the same main-side artifact store the
 * renderer's provider reaches over IPC.
 */
function mainHostSandboxCode(): MainHostSandboxCodeOptions {
  return {}
}

/**
 * Generic key-value access for the main-host run ledger reservation records. Unlike the
 * memory store, these keys are service-owned (`basic-chat:inference-reservations:*`), so no
 * allow-list applies; the values never cross into the renderer's storage.
 */
function basicChatKeyValueStorage(): Pick<KeyValueStoragePort, 'get' | 'set'> {
  return {
    get: async <T>(key: string) => (store.get(key) ?? null) as T | null,
    set: async <T>(key: string, value: T) => {
      ;(store.set as (key: string, value: unknown) => void)(key, value)
    },
  }
}

export function registerBasicChatRunHandlers(
  getOwner: () => WebContents | undefined,
  openStorage = openBasicChatStorage,
  mcp?: MainMcpRuntime,
  ptcSupervisor?: PtcSupervisor,
  approvalNotifier?: ApprovalNotifier
) {
  // Live reply pushes cost the window's UI thread even for chats it is not showing;
  // send them only for the chat on screen. Saves and status events are unaffected.
  let visibleSessionId: string | null = null
  ipcMain.handle(basicChatVisibleSession, (event, raw: unknown) => {
    if (event.sender !== getOwner()) return
    visibleSessionId = typeof raw === 'string' && raw.length > 0 ? raw : null
  })
  // Each chat's attached knowledge base, as the window's ui store holds it.
  let knowledgeBases: Record<string, { id: number; name: string }> = {}
  ipcMain.handle(basicChatKnowledgeBases, (event, raw: unknown) => {
    if (event.sender !== getOwner()) return
    const parsed = z.record(z.string(), z.object({ id: z.number(), name: z.string() }).optional()).safeParse(raw)
    if (!parsed.success) return
    knowledgeBases = Object.fromEntries(
      Object.entries(parsed.data).filter((entry): entry is [string, { id: number; name: string }] => Boolean(entry[1]))
    )
  })
  const resolvePtcSupervisor = (): PtcSupervisor | undefined => {
    if (ptcSupervisor) return ptcSupervisor
    try {
      const supervisor = createPtcSupervisor(
        () => app.getAppPath(),
        app.isPackaged,
        () => process.resourcesPath
      )
      app.on('before-quit', () => supervisor.killAll())
      return supervisor
    } catch {
      return undefined
    }
  }
  let supervisor: PtcSupervisor | undefined
  const ptcHost = (): MainPtcHost | undefined => {
    if (supervisor) return new MainPtcHost(supervisor)
    supervisor = resolvePtcSupervisor()
    return supervisor ? new MainPtcHost(supervisor) : undefined
  }
  const log = getLogger('basic-chat-runs')
  setBasicChatStepTrace((line, data) => log.info(line, data))
  let service: BasicChatRunService | undefined
  let opened: Promise<MainBasicChatHandle> | undefined
  if (mainInferenceSchedulingEnabled) {
    const hub = new BasicChatEventHub()
    setMainBasicChatEventHub(hub)
    // Slice 7l: one repository over the main-owned memory store, the same keys the
    // renderer's memory UI writes; prompts read it and the memory tools write it.
    const memoryRepository = createBasicChatPromptHostRepository(mainMemoryStorage())
    const promptPreparer = new BasicChatPromptPreparer({
      repository: memoryRepository,
      loadWorkspaceInstructions,
    })
    function openMain(): Promise<MainBasicChatHandle> {
      opened ??= openStorage()
        .then(async (storage) => {
          if (mcp) {
            await mcp.sync().catch((error: unknown) => log.warn('MCP server sync failed', error))
          }
          const host = ptcHost()
          service = new BasicChatRunService(
            storage,
            inferenceScheduler,
            async (selection) => {
              const { settings } = desktopSettings.readForOperation()
              return {
                model: await createModel(selection, settings),
                concurrency: resolveProviderConcurrency(selection.provider, settings),
              }
            },
            (error: unknown) => log.error('A main-host basic chat operation failed', error),
            undefined,
            // Prompt preparation resolves the global memory state from the
            // admitted settings revision; credentials stay behind the seam.
            async (input) => {
              const { settings } = desktopSettings.readForOperation()
              const folders = z.array(SessionFolderSchema).catch([]).parse(store.get('session-folders'))
              const conversationPrompt = resolveConversationPrompt(settings, folders, input.session)
              const preparation = await promptPreparer.prepare({
                ...input,
                globalMemoryState: {
                  memoryEnabled: settings.memoryEnabled,
                  memoryStateToken: settings.memoryStateToken,
                },
              })
              return { ...preparation, conversationPrompt }
            },
            // Compaction dependencies: committed global settings for policy and
            // summary defaults, the summary selection chain (minus the remote
            // fast model, which main cannot read), and the ledger-shaped
            // summary reservation.
            () => desktopSettings.readForOperation().settings,
            (sessionSettings) => {
              const { settings } = desktopSettings.readForOperation()
              const naming = settings.threadNamingModel
              if (naming?.provider && naming?.model) {
                return { provider: naming.provider, modelId: naming.model }
              }
              if (sessionSettings.provider && sessionSettings.modelId) {
                return { provider: sessionSettings.provider, modelId: sessionSettings.modelId }
              }
              const defaultModel = settings.defaultChatModel
              if (defaultModel?.provider && defaultModel?.model) {
                return { provider: defaultModel.provider, modelId: defaultModel.model }
              }
              throw new Error('No summary model is configured')
            },
            createBasicChatInferenceReservation(basicChatKeyValueStorage()),
            // Run-ledger mirror: host-driven turns have no renderer-side run row,
            // so push admission and terminal state into the renderer's ledger to
            // keep the tool-admission gate satisfied.
            (event) => {
              hub.emit(event.sessionId, 'run', event)
              approvalNotifier?.notifyRun(event, async () => (await storage.readSessionHeader(event.sessionId))?.header.name)
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatRunMirror, event)
            },
            (event) => {
              hub.emit(event.sessionId, 'compaction', event)
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatCompactionMirror, event)
            },
            // Main-host work-mode tool execution (Slice 7f pass 3): real
            // executors and main-side admission behind the approval service.
            {
              readSafetyLists: effectiveSafetyLists,
              webTools: mainHostWebTools,
              skills: mainHostSkills,
              attachmentRag: () => mainHostAttachmentRag(storage),
              sandboxCode: mainHostSandboxCode,
              // Memory tools follow the renderer gate: a Copilot with its own memory, or the global switch.
              memory: async (copilotId) => {
                const writes = memoryRepository.memoryWrites
                if (!writes) return undefined
                const selection = await memoryRepository.selectCopilotMemory(copilotId)
                const enabled =
                  selection.scope.type === 'copilot' ||
                  desktopSettings.readForOperation().settings.memoryEnabled !== false
                return enabled ? createMemoryTools({ memory: writes, scope: selection.scope }) : undefined
              },
              browser: (sessionId) => {
                const owner = getOwner()
                return owner && !owner.isDestroyed() ? mainHostBrowserFor(owner, sessionId) : undefined
              },
              knowledgeBase: async (sessionId) => {
                const knowledgeBase = knowledgeBases[sessionId]
                if (!knowledgeBase) return undefined
                return createKnowledgeBaseToolSet(mainKnowledgeBaseToolPort, knowledgeBase.id, knowledgeBase.name)
              },
              scheduledTasks: () => {
                const scheduler = getTaskScheduler()
                return scheduler ? createScheduledTasksToolSet(scheduler, listSavedAssistants) : undefined
              },
              executeTool: (input) =>
                executeMainHostTool(input, {
                  ...(mcp ? { mcp: mcp.service } : {}),
                  webTools: mainHostWebTools,
                  skills: mainHostSkills,
                  attachmentRag: () => mainHostAttachmentRag(storage),
                  sandboxCode: mainHostSandboxCode,
                }),
              resolveCommandRetry: mainHostResolveCommandRetry,
              fileMutationAdmission: mainHostFileMutationAdmission,
              checkFileVersion: mainHostCheckFileVersion,
              ...(mcp ? { mcp: mcp.service } : {}),
              ...(host ? { ptc: host } : {}),
              onReplyStream: (event) => {
                // `done` always goes through so a chat never keeps a stale live frame.
                if (!('done' in event && event.done) && event.sessionId !== visibleSessionId) return
                const owner = getOwner()
                if (owner && !owner.isDestroyed()) owner.send(basicChatReplyStream, event)
              },
              onToolProgress: (event) => {
                // Ephemeral observation: live fan-out only, never replayed.
                hub.emitEphemeral(event.sessionId, 'tool-progress', event)
                const owner = getOwner()
                if (owner && !owner.isDestroyed()) owner.send(basicChatToolProgress, event)
              },
            },
            // Approval request push: created and resolved requests reach the renderer,
            // the event hub and (for a new pending request) the desktop notifier.
            (event) => {
              hub.emit(event.sessionId, 'approval', event)
              approvalNotifier?.notify(event, async () => (await storage.readSessionHeader(event.sessionId))?.header.name)
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatApprovalMirror, event)
            },
            // Judge review push: created and updated review records reach the renderer.
            (event) => {
              hub.emit(event.sessionId, 'judge', event)
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatJudgeMirror, event)
            }
          )
          // A restart must re-drive whatever the durable queue still holds.
          void service.recoverQueuedWork().catch((error: unknown) => log.error('Queued work recovery failed', error))
          return { service, store: storage } as MainBasicChatHandle
        })
        .catch((error: unknown) => {
          opened = undefined
          throw error
        })
      return opened
    }

    const gateway = createBasicChatRunGateway(openMain)
    setMainBasicChatGateway(gateway)
    void app
      .whenReady()
      .then(openMain)
      .catch(() => log.error('Could not initialize basic chat session storage'))

    for (const operation of [
      'create',
      'send',
      'requestSteer',
      'read',
      'cancel',
      'auxiliary',
      'imagePaint',
      'compact',
      'readQueue',
      'removeQueued',
      'updateQueued',
      'clearQueued',
      'resumeQueue',
      'migrateQueue',
      'cancelSession',
      'readApprovals',
      'answerApproval',
      'judgeStart',
      'judgeAnswer',
      'judgeRead',
    ] as const) {
      ipcMain.handle(BASIC_CHAT_RUNS[operation], async (event, raw: unknown) => {
        const owner = getOwner()
        if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
          throw new Error('Basic chat runs are only available to the main application window.')
        }
        if (operation === 'imagePaint') {
          // In-flight paint images ride a push event bound to the initiating owner.
          return gateway.imagePaint(raw, (progress) => {
            if (!event.sender.isDestroyed()) event.sender.send(basicChatImagePaintProgress, progress)
          })
        }
        if (operation === 'answerApproval') {
          return gateway.answerApproval(raw, APPROVAL_CLIENT_ID)
        }
        if (operation === 'judgeAnswer') {
          return gateway.judgeAnswer(raw, APPROVAL_CLIENT_ID)
        }
        if (operation === 'migrateQueue') {
          const result = await gateway.migrateQueue(raw)
          // Dropped items are visible with their session and item id for follow-up.
          for (const dropped of (result as { dropped: { id: string; reason: string }[] }).dropped) {
            log.warn(`Queue migration dropped item ${dropped.id} for session: ${dropped.reason}`)
          }
          return result
        }
        return gateway[operation](raw)
      })
    }
  }
  return () => service?.hasActiveRuns() ?? false
}
