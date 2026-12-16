import {
  BASIC_CHAT_RUNS,
  basicChatApprovalMirror,
  basicChatCompactionMirror,
  basicChatImagePaintProgress,
  basicChatJudgeMirror,
  basicChatRunMirror,
  basicChatToolProgress,
} from '@shared/basic-chat-runs'
import { judgeAnswerIpcSchema } from './basic-chat-judge'
import { BasicChatApprovalDecisionSchema } from '@shared/basic-chat-approvals'
import { z } from 'zod'
import type { KeyValueStoragePort } from '@chatbox/core/ports'
import { resolveProviderConcurrency } from '@shared/inference/provider-concurrency'
import { app, ipcMain, type WebContents } from 'electron'
import { createModel } from './adapters'
import { createBasicChatInferenceReservation } from './basic-chat-inference-reservation'
import { BasicChatPromptPreparer, createBasicChatPromptHostRepository } from './basic-chat-prompt-preparation'
import { BasicChatRunService } from './basic-chat-run-service'
import { openBasicChatStorage } from './basic-chat-session-storage'
import { inferenceScheduler, mainInferenceSchedulingEnabled } from './inference-scheduling'
import {
  executeMainHostTool,
  mainHostCheckFileVersion,
  mainHostFileMutationAdmission,
  mainHostResolveCommandRetry,
} from './main-host-tool-executor'
import type { MainMcpRuntime } from './mcp/mcp-runtime'
import { MainPtcHost } from './ptc/main-ptc-host'
import { createPtcSupervisor } from './sandbox/ptc-ipc'
import type { PtcSupervisor } from './sandbox/ptc-supervisor'
import { effectiveSafetyLists } from './safety-list-settings'
import { desktopSettings, store } from './store-node'
import { getLogger } from './util'
import { loadWorkspaceInstructions } from './workspace-instructions'

/**
 * The main-host memory/persona read path: the same durable keys the renderer
 * persists through the generic store channel, read directly so off-renderer
 * runs never depend on renderer storage. Only the renderer's UI mirrors are
 * renderer-only; the durable values live here.
 */
// The renderer sends only the request identity and the decision; client id,
// command, directory and approval data stay service-owned.
const approvalAnswerPayloadSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    requestId: z.string().min(1).max(256),
    decision: BasicChatApprovalDecisionSchema,
  })
  .strict()
const approvalSessionIdSchema = z.string().min(1).max(256)
const APPROVAL_CLIENT_ID = 'desktop-main-window'

function basicChatMemoryStorage(): Pick<KeyValueStoragePort, 'get' | 'set'> {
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
  ptcSupervisor?: PtcSupervisor
) {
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
  let service: BasicChatRunService | undefined
  let opening: Promise<BasicChatRunService> | undefined
  if (mainInferenceSchedulingEnabled) {
    const promptPreparer = new BasicChatPromptPreparer({
      repository: createBasicChatPromptHostRepository(basicChatMemoryStorage()),
      loadWorkspaceInstructions,
    })
    function getService() {
      opening ??= openStorage()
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
            () => log.error('A main-host basic chat operation failed'),
            undefined,
            // Prompt preparation resolves the global memory state from the
            // admitted settings revision; credentials stay behind the seam.
            (input) => {
              const { settings } = desktopSettings.readForOperation()
              return promptPreparer.prepare({
                ...input,
                globalMemoryState: {
                  memoryEnabled: settings.memoryEnabled,
                  memoryStateToken: settings.memoryStateToken,
                },
              })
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
            createBasicChatInferenceReservation(basicChatMemoryStorage()),
            // Run-ledger mirror: host-driven turns have no renderer-side run row,
            // so push admission and terminal state into the renderer's ledger to
            // keep the tool-admission gate satisfied.
            (event) => {
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatRunMirror, event)
            },
            (event) => {
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatCompactionMirror, event)
            },
            // Main-host work-mode tool execution (Slice 7f pass 3): real
            // executors and main-side admission behind the approval service.
            {
              readSafetyLists: effectiveSafetyLists,
              executeTool: (input) => executeMainHostTool(input, mcp ? { mcp: mcp.service } : {}),
              resolveCommandRetry: mainHostResolveCommandRetry,
              fileMutationAdmission: mainHostFileMutationAdmission,
              checkFileVersion: mainHostCheckFileVersion,
              ...(mcp ? { mcp: mcp.service } : {}),
              ...(host ? { ptc: host } : {}),
              onToolProgress: (event) => {
                const owner = getOwner()
                if (owner && !owner.isDestroyed()) owner.send(basicChatToolProgress, event)
              },
            },
            // Approval request push: created and resolved requests reach the renderer.
            (event) => {
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatApprovalMirror, event)
            },
            // Judge review push: created and updated review records reach the renderer.
            (event) => {
              const owner = getOwner()
              if (owner && !owner.isDestroyed()) owner.send(basicChatJudgeMirror, event)
            }
          )
          // A restart must re-drive whatever the durable queue still holds.
          void service.recoverQueuedWork().catch((error: unknown) => log.error('Queued work recovery failed', error))
          return service
        })
        .catch((error: unknown) => {
          opening = undefined
          throw error
        })
      return opening
    }

    void app
      .whenReady()
      .then(getService)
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
        const service = await getService()
        if (operation === 'imagePaint') {
          // In-flight paint images ride a push event bound to the initiating owner.
          return service.imagePaint(raw, (progress) => {
            if (!event.sender.isDestroyed()) event.sender.send(basicChatImagePaintProgress, progress)
          })
        }
        if (operation === 'readApprovals') {
          return service.readApprovals({ sessionId: approvalSessionIdSchema.parse(raw) })
        }
        if (operation === 'answerApproval') {
          const command = approvalAnswerPayloadSchema.parse(raw)
          return service.answerApproval({ ...command, clientId: APPROVAL_CLIENT_ID })
        }
        if (operation === 'judgeRead') {
          return service.judgeRead({ sessionId: approvalSessionIdSchema.parse(raw) })
        }
        if (operation === 'judgeAnswer') {
          const command = judgeAnswerIpcSchema.parse(raw)
          return service.judgeAnswer({ ...command, clientId: APPROVAL_CLIENT_ID })
        }
        if (operation === 'migrateQueue') {
          const result = await service.migrateQueue(raw)
          // Dropped items are visible with their session and item id for follow-up.
          for (const dropped of result.dropped) {
            log.warn(`Queue migration dropped item ${dropped.id} for session ${result.sessionId}: ${dropped.reason}`)
          }
          return result
        }
        return service[operation](raw)
      })
    }
  }
  return () => service?.hasActiveRuns() ?? false
}
