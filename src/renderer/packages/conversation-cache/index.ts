// Composition root for the conversation-cache integration: the real transport and
// the real settings/session readers, wired into one sync object the session
// lifecycle handlers use.
//
// The transport asks for the desktop main process (`useProxy: true`) on purpose.
// Lamina answers its control routes only to its own page or to a client whose
// Origin is not foreign (src/server/http_server.cpp: own_page -> foreign_origin),
// and a browser-context fetch carries the page's Origin. The main-process request
// path sends none, which is also how a local engine is reached without a CORS
// preflight those routes never grant.

import { getLogger } from '@/lib/utils'
import platform from '@/platform'
import { getSessionSettings } from '@/stores/session/session-settings'
import { settingsStore } from '@/stores/settingsStore'
import { apiRequest } from '@/utils/request'
import { createConversationCacheSync } from './cache-sync'
import { createApiRequestTransport } from './transport'

const log = getLogger('conversation-cache')

export const conversationCacheSync = createConversationCacheSync({
  getSettings: () => settingsStore.getState().getSettings(),
  getSessionSettings: (sessionId, header) => getSessionSettings(sessionId, header),
  platformType: platform.type,
  log: (message, context) => {
    log.warn(message, context)
  },
  diagnostics: (event, context) => {
    log.info(`[cache-diag] ${event}`, context)
  },
  // Not apiRequest directly: see transport.ts for why the status has to survive it.
  transport: createApiRequestTransport(apiRequest, (event, context) => {
    log.info(`[cache-diag] transport ${event}`, context)
  }),
})
