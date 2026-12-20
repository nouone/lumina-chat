import { shouldBackfillThreadName, UNTITLED_SESSION_NAME } from '@chatbox/core'
import { type SessionNameGenerationOptions, SessionNamingService } from '@chatbox/core/application/session'
import type { SessionHeader } from '@chatbox/core/ports'
import { currentModelFactory } from '@/adapters/CurrentModelFactory'
import { rendererApplication } from '@/app/renderer-application'
import { languageNameMap } from '@/i18n/locales'
import { conversationCacheSync } from '@/packages/conversation-cache'
import { createHostAwareModel, mainHostAuxiliaryEnabled } from '@/packages/host-auxiliary-generation'
import { convertToModelMessages } from '@/packages/model-calls/message-utils'
import { settingsService } from '@/settings-runtime'
import { createRelatedRunInferenceBudget } from '@/stores/run-inference-budget'
import { reportError } from '@/utils/sentry'
import { createAttachmentResolver } from './attachment-resolver'

const namingService = new SessionNamingService({
  sessions: {
    getSessionHeader: (sessionId) => rendererApplication.sessions.getSessionHeader(sessionId),
    readSessionNamingMessages: (request) => rendererApplication.sessions.readSessionNamingMessages(request),
    updateSessionHeader: (sessionId, updater) => rendererApplication.sessions.updateSessionHeader(sessionId, updater),
    executeStructureCommand: (sessionId, operation, onCommitted) =>
      rendererApplication.sessions.executeStructureCommand(sessionId, operation, onCommitted),
  },
  settings: settingsService,
  // Auto-title rides the named main auxiliary operation when desktop main-host
  // mediation is active; otherwise the current renderer factory builds the model.
  models: mainHostAuxiliaryEnabled()
    ? { createModel: (settings) => createHostAwareModel(settings, { purpose: 'autoTitle' }) }
    : currentModelFactory,
  async createInferenceBudget(sessionId, messages, settings, global) {
    if (!settings.provider || !settings.modelId) return
    return createRelatedRunInferenceBudget(
      sessionId,
      settings.provider,
      settings.modelId,
      global.providers?.[settings.provider]?.apiHost,
      {
        userMessageIds: messages.filter(({ role }) => role === 'user').map(({ id }) => id),
      }
    )
  },
  scheduler: {
    schedule(callback, delayMs) {
      const timeout = setTimeout(() => {
        void Promise.resolve()
          .then(callback)
          .catch((error: unknown) => {
            reportError(error, { domain: 'ai-generation', operation: 'generate_session_name' })
          })
      }, delayMs)
      return { cancel: () => clearTimeout(timeout) }
    },
  },
  getLanguageName: (language) => languageNameMap[language],
  // Before spending a model request, ask the engine whether it already stores a
  // title for this conversation (GET /props capabilities.conversation_cache.get).
  // The sync object is capability-gated and never rejects, so other providers and
  // engines without the route fall through to generation untouched.
  lookupStoredName: (sessionId) => conversationCacheSync.lookupSessionName(sessionId),
  attachmentContent: { read: (key) => createAttachmentResolver().read(key) },
  toModelMessages: (messages, model) =>
    convertToModelMessages(messages, { modelSupportVision: model.isSupportVision() }),
  reportUnexpectedError: (error) => {
    reportError(error, {
      domain: 'ai-generation',
      operation: 'generate_session_name',
    })
  },
})

export async function modifyNameAndThreadName(sessionId: string, name: string) {
  return namingService.modifyNameAndThreadName(sessionId, name)
}

export async function modifyThreadName(sessionId: string, threadName: string) {
  return namingService.modifyThreadName(sessionId, threadName)
}

export function syncSessionAutoTitle(sessionId: string, options?: SessionNameGenerationOptions) {
  const scheduling = options ? namingService.syncAutoTitle(sessionId, options) : namingService.syncAutoTitle(sessionId)
  return scheduling.catch((error: unknown) => {
    reportError(error, { domain: 'ai-generation', operation: 'generate_session_name' })
  })
}

export async function syncSessionAutoTitleOnOpen(session: SessionHeader, isCurrent: () => boolean): Promise<void> {
  if (
    !shouldBackfillThreadName(session) &&
    (settingsService.getSettings().autoGenerateTitle === false ||
      (session.name !== UNTITLED_SESSION_NAME && session.threadName))
  )
    return
  if (isCurrent()) await syncSessionAutoTitle(session.id)
}

export function clearSessionNameGenerationState(sessionId: string): void {
  namingService.clearSessionState(sessionId)
}
