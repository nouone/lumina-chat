import type { Settings } from './types'

export const DESKTOP_SETTINGS = {
  read: 'desktop-settings:read',
  changed: 'desktop-settings:changed',
  commit: 'desktop-settings:commit',
  portableExport: 'desktop-settings:portable-export',
} as const

/** The revision survives restart. The epoch changes whenever a host opens the store. */
export interface SettingsRevision {
  epoch: string
  revision: number
}

/** Settings snapshot for the authorized desktop window. */
export interface CommittedSettings extends SettingsRevision {
  settings: Settings
  status: 'ready' | 'missing' | 'invalid' | 'credentials-blocked'
  credentialProblem?: 'unavailable' | 'unreadable' | 'transaction'
  credentials?: Record<string, { apiKey: boolean; aws: boolean; oauth: boolean }>
}

export type SettingsCommand = {
  expected: SettingsRevision
} & (
  | { operation: 'replace'; settings: unknown }
  | { operation: 'reset' }
  | { operation: 'import'; settings: unknown; credentials: boolean }
  | {
      operation: 'credential'
      providerId: string
      change:
        | { family: 'apiKey'; value: string | null }
        | { family: 'aws'; value: { accessKey: string; secretKey: string; sessionToken?: string } | null }
        | { family: 'oauth'; value: null }
    }
)

export interface DesktopSettingsClient {
  exportPortable?(credentials: boolean): Promise<Record<string, unknown>>
  read(): Promise<CommittedSettings>
  commit(command: SettingsCommand): Promise<CommittedSettings>
}
