import { BASIC_CHAT_RUNS, basicChatImagePaintProgress } from '@shared/basic-chat-runs'
import { resolveProviderConcurrency } from '@shared/inference/provider-concurrency'
import { app, ipcMain, type WebContents } from 'electron'
import { createModel } from './adapters'
import { BasicChatRunService } from './basic-chat-run-service'
import { openBasicChatStorage } from './basic-chat-session-storage'
import { inferenceScheduler, mainInferenceSchedulingEnabled } from './inference-scheduling'
import { desktopSettings } from './store-node'
import { getLogger } from './util'

export function registerBasicChatRunHandlers(
  getOwner: () => WebContents | undefined,
  openStorage = openBasicChatStorage
) {
  const log = getLogger('basic-chat-runs')
  let service: BasicChatRunService | undefined
  let opening: Promise<BasicChatRunService> | undefined
  if (mainInferenceSchedulingEnabled) {
    function getService() {
      opening ??= openStorage()
        .then((storage) => {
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
            () => log.error('A main-host basic chat operation failed')
          )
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

    for (const operation of ['create', 'send', 'read', 'cancel', 'auxiliary', 'imagePaint'] as const) {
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
        return service[operation](raw)
      })
    }
  }
  return () => service?.hasActiveRuns() ?? false
}
