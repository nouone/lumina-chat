import { resolveProviderPageUrl } from '@/utils/resolve-monitor-url'
import type { SessionHeader } from '@chatbox/core/ports'
import { type SessionSettings, SessionSettingsSchema } from '@shared/types'
import { useMemo } from 'react'
import { rendererApplication } from '@/app/renderer-application'
import type { TokenModel } from '@/packages/token'
import * as defaults from '../../../shared/defaults'
import { settingsStore, useSettingsStore } from '../settingsStore'
import { type GlobalChatDefaults, inheritChatSettings } from './session-settings-inheritance'

const useSession = (sessionId: string | null) => rendererApplication.sessionHooks.useSessionHeader(sessionId)

function mergeDefaultSessionSettings(
  session: Pick<SessionHeader, 'type' | 'settings'>,
  globalSettings: GlobalChatDefaults
): SessionSettings {
  if (session.type === 'picture') {
    return SessionSettingsSchema.parse({
      ...defaults.pictureSessionSettings(),
      ...session.settings,
    })
  } else {
    const chatDefaults = defaults.chatSessionSettings()
    return SessionSettingsSchema.parse({
      ...chatDefaults,
      ...inheritChatSettings(session.settings, globalSettings, chatDefaults.provider ?? ''),
    })
  }
}

/**
 * The chat's monitor URL plus whether the chat's header has resolved yet.
 * While `pending`, the URL falls back to the global defaults and can differ
 * from the chat's real one; consumers that must not flicker while switching
 * chats hold their last resolved value through that window instead.
 */
export function useSessionMonitorUrlState(sessionId: string | null) {
  const header = useSession(sessionId)
  const { sessionSettings } = useSessionSettings(sessionId)
  const provider = sessionSettings.provider
  const url = useSettingsStore((state) => {
    const settings = provider ? state.providers?.[provider] : undefined
    return resolveProviderPageUrl(provider, settings)
  })
  return { url, pending: sessionId !== null && header.session === undefined && !header.isError }
}

export function useSessionMonitorUrl(sessionId: string | null) {
  return useSessionMonitorUrlState(sessionId).url
}

/** The chat's provider id (null while the header resolves); used to look up its page segments. */
export function useSessionProviderId(sessionId: string | null): string | null {
  return useSessionSettings(sessionId).sessionSettings.provider ?? null
}

// Chat parameters the session leaves unset follow the global new-chat defaults.
export function useSessionSettings(sessionId: string | null) {
  const { session } = useSession(sessionId)
  const globalSettings = useSettingsStore((state) => state)

  const sessionSettings = useMemo(() => {
    if (!session) {
      return SessionSettingsSchema.parse(globalSettings)
    }
    return mergeDefaultSessionSettings(session, globalSettings)
  }, [session, globalSettings])

  return { sessionSettings }
}

export async function getSessionHeader(sessionId: string): Promise<SessionHeader | null> {
  return (await rendererApplication.sessions.readSessionMessages({ sessionId, messageIds: [] }))?.header ?? null
}

export async function getSessionSettings(sessionId: string, header?: SessionHeader) {
  const session = header ?? (await getSessionHeader(sessionId))
  if (!session) {
    const globalSettings = settingsStore.getState().getSettings()
    return SessionSettingsSchema.parse(globalSettings)
  }
  return mergeDefaultSessionSettings(session, settingsStore.getState().getSettings())
}

/**
 * The session's chat model as a token-estimation model ref. This is the same
 * resolution the InputBox feeds into useTokenEstimation, so counts cached
 * against it (e.g. the draft worker's) stay addressable from non-React code.
 */
export function getSessionTokenModel(session: Pick<SessionHeader, 'type' | 'settings'>): TokenModel | undefined {
  const { provider, modelId } = mergeDefaultSessionSettings(session, settingsStore.getState().getSettings())
  return provider && modelId ? { provider, modelId } : undefined
}
