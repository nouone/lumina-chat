import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  createDefaultSettings,
  decodePersistedSettings,
  encodePersistedSettings,
  mergeSettingsWithDefaults,
  migrateSettings,
  SETTINGS_PERSIST_VERSION,
  SettingsSchema,
} from '@chatbox/core/domain/settings'
import { projectSettingsForExport } from '@chatbox/core/application/settings'
import { validateBackupGlobal } from '@chatbox/core/backup-host'
import { toOAuthSettingsProviderId } from '@shared/oauth/provider-mapping'
import type { OAuthCredentials } from '@shared/oauth'
import type { CommittedSettings, SettingsRevision } from '@shared/desktop-settings'
import { type LegacyFlatSettings, migrateLegacyProviderSettings } from '@shared/migration/legacy-provider-settings'
import type { Settings } from '@shared/types'
import { z } from 'zod'
import {
  attachModelCredentials,
  CredentialStorageError,
  type DesktopCredentialStore,
  type ProviderSecrets,
  splitModelCredentials,
  stripModelCredentials,
} from './desktop-credential-store'

const revisionSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1)
const expected = z.object({ epoch: z.string(), revision: revisionSchema }).strict()
const commandSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('replace'), expected, settings: z.unknown() }).strict(),
  z.object({ operation: z.literal('reset'), expected }).strict(),
  z.object({ operation: z.literal('import'), expected, settings: z.unknown(), credentials: z.boolean() }).strict(),
  z
    .object({
      operation: z.literal('credential'),
      expected,
      providerId: z.string().min(1),
      change: z.discriminatedUnion('family', [
        z.object({ family: z.literal('apiKey'), value: z.string().min(1).nullable() }).strict(),
        z
          .object({
            family: z.literal('aws'),
            value: z
              .object({
                accessKey: z.string().min(1),
                secretKey: z.string().min(1),
                sessionToken: z.string().optional(),
              })
              .strict()
              .nullable(),
          })
          .strict(),
        z.object({ family: z.literal('oauth'), value: z.null() }).strict(),
      ]),
    })
    .strict(),
])

export function decodeDesktopSettings(value: unknown, legacy: boolean): Settings {
  const persisted = decodePersistedSettings(value)
  if (!persisted) throw new Error('Settings must be an object.')
  const record = value as Record<string, unknown>
  const fields = { ...(persisted.settings as Record<string, unknown>) }
  delete fields.__revision
  delete fields.__encryptedSettings
  if (
    Object.hasOwn(record, '__version') &&
    (typeof record.__version !== 'number' ||
      !Number.isInteger(record.__version) ||
      record.__version < 0 ||
      record.__version > SETTINGS_PERSIST_VERSION)
  ) {
    throw new Error('Unsupported settings version.')
  }
  // Preserve old global defaults for the renderer's remaining session upgrade.
  const flat = legacy && persisted.version < SETTINGS_PERSIST_VERSION && fields.providers === undefined
  const source = flat ? { ...fields, ...migrateLegacyProviderSettings(fields as LegacyFlatSettings) } : fields
  const settings =
    persisted.version === SETTINGS_PERSIST_VERSION
      ? SettingsSchema.parse(mergeSettingsWithDefaults(source))
      : migrateSettings(source, persisted.version, { isDesktopLike: true })
  return legacy ? { ...fields, ...settings } : settings
}

interface SettingsDisk {
  read(): unknown
  write(value: ReturnType<typeof encodePersistedSettings> & { __revision: number; __encryptedSettings?: true }): void
  isLegacyProfile(): boolean
}

/** The synchronous disk transaction completes before the next snapshot becomes visible. */
export class DesktopSettingsAuthority {
  private readonly epoch = randomUUID()
  private current?: CommittedSettings

  private oauthEpoch = randomUUID()
  private readonly oauthGenerations = new Map<string, string>()
  private readonly listeners = new Set<(snapshot: CommittedSettings) => void>()
  private readonly refreshing = new Map<string, { generation: string; promise: Promise<OAuthCredentials> }>()

  constructor(
    private readonly disk: SettingsDisk,
    private readonly credentials?: DesktopCredentialStore,
    private readonly publish: (snapshot: CommittedSettings) => void = () => {}
  ) {}

  subscribe(listener: (snapshot: CommittedSettings) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get protectsCredentials() {
    return this.credentials !== undefined
  }

  private writeRecovery = (raw: Record<string, unknown>) => {
    const { __revision, ...settings } = raw
    this.disk.write({
      ...encodePersistedSettings(stripModelCredentials(decodeDesktopSettings(settings, true))),
      __revision: revisionSchema.parse(__revision),
      __encryptedSettings: true,
    })
  }

  private formatFailure(error: unknown): never {
    if (error instanceof CredentialStorageError) throw error
    throw new Error('Provider settings could not be validated or saved.')
  }

  /** Main-only operation view. Callers pin it before any asynchronous admission work. */
  readForOperation(): CommittedSettings {
    const snapshot = this.read()
    if (snapshot.status === 'credentials-blocked')
      throw new CredentialStorageError(snapshot.credentialProblem ?? 'transaction')
    const vault = this.credentials?.read()
    return vault ? { ...snapshot, settings: attachModelCredentials(snapshot.settings, vault) } : snapshot
  }

  exportPortable(includeCredentials: boolean) {
    const snapshot = includeCredentials ? this.readForOperation() : this.read()
    return projectSettingsForExport(
      includeCredentials ? snapshot.settings : stripModelCredentials(snapshot.settings),
      includeCredentials
    )
  }

  read(): CommittedSettings {
    if (!this.current || this.current.status === 'credentials-blocked') {
      this.current = this.credentials ? this.hydrateProtected() : this.hydrate()
    }
    return structuredClone(this.current)
  }

  commit(raw: unknown): CommittedSettings {
    const parsed = commandSchema.safeParse(raw)
    if (!parsed.success) throw new Error('Invalid settings command.')
    const command = parsed.data
    const current = this.read()
    this.assertRevision(command.expected, current)
    if (command.operation === 'credential') {
      if (!this.credentials) throw new Error('The encrypted credential store is not active.')
      const { family, value } = command.change
      return this.mutateCredential(
        command.providerId,
        family,
        family === 'apiKey' ? { apiKey: value ?? undefined } : (value ?? {})
      )
    }
    try {
      if (command.operation === 'import') {
        validateBackupGlobal({ type: 'global', category: 'settings', id: 'settings', value: command.settings })
      }
      let settings =
        command.operation === 'reset'
          ? createDefaultSettings()
          : decodeDesktopSettings(command.settings, command.operation === 'import' || this.disk.isLegacyProfile())
      if (!this.credentials) return this.save(settings)
      if (command.operation !== 'reset') {
        const existing = this.readForOperation().settings
        const supplied =
          command.operation === 'import' && command.credentials ? splitModelCredentials(settings).vault : undefined
        settings = stripModelCredentials(settings)
        const previousVault = splitModelCredentials(existing).vault
        const proposed = {
          ...previousVault,
          providers: Object.create(null) as typeof previousVault.providers,
          defaults: Object.create(null) as typeof previousVault.defaults,
        }
        const merge = (previous?: ProviderSecrets, incoming?: ProviderSecrets) => ({
          ...previous,
          ...incoming,
          ...(incoming && ('accessKey' in incoming || 'secretKey' in incoming || 'sessionToken' in incoming)
            ? { accessKey: incoming.accessKey, secretKey: incoming.secretKey, sessionToken: incoming.sessionToken }
            : {}),
        })
        for (const id of Object.keys(previousVault.providers)) {
          if (!Object.hasOwn(settings.providers ?? {}, id)) {
            this.oauthGenerations.set(toOAuthSettingsProviderId(id) ?? id, randomUUID())
          }
        }
        for (const id of Object.keys(settings.providers ?? {})) {
          proposed.providers[id] = merge(
            Object.hasOwn(previousVault.providers, id) ? previousVault.providers[id] : undefined,
            supplied && Object.hasOwn(supplied.providers, id) ? supplied.providers[id] : undefined
          )
        }
        for (const { id } of settings.customProviders ?? []) {
          proposed.defaults[id] = merge(
            Object.hasOwn(previousVault.defaults, id) ? previousVault.defaults[id] : undefined,
            supplied && Object.hasOwn(supplied.defaults, id) ? supplied.defaults[id] : undefined
          )
        }
        settings = attachModelCredentials(settings, proposed)
      }
      if (command.operation === 'import' || command.operation === 'reset') this.invalidateOAuth()
      return this.save(settings)
    } catch (error) {
      if (!this.credentials) throw error
      this.formatFailure(error)
    }
  }

  private assertRevision(expected: SettingsRevision, current: CommittedSettings) {
    if (expected.epoch !== current.epoch || expected.revision !== current.revision) {
      throw new Error('Settings changed. Reload settings before editing again.')
    }
  }

  private mutateCredential(id: string, family: 'apiKey' | 'aws' | 'oauth', value: ProviderSecrets) {
    const { settings } = this.readForOperation()
    const oauthId = toOAuthSettingsProviderId(id) ?? id
    this.oauthGenerations.set(oauthId, randomUUID())
    const providerId = family === 'oauth' ? (toOAuthSettingsProviderId(id) ?? id) : id
    const providers = { ...settings.providers }
    const previous = Object.hasOwn(providers, providerId) ? providers[providerId] : {}
    const next = { ...previous }
    const fields = family === 'aws' ? (['accessKey', 'secretKey', 'sessionToken'] as const) : ([family] as const)
    for (const field of fields) delete next[field]
    Object.defineProperty(providers, providerId, { value: { ...next, ...value }, enumerable: true, configurable: true })
    settings.providers = providers
    // An explicit clear must also remove any value inherited from custom defaults.
    const custom = settings.customProviders?.find((entry) => entry.id === providerId)
    if (custom?.defaultSettings) for (const field of fields) delete custom.defaultSettings[field]
    return this.save(settings)
  }

  private invalidateOAuth() {
    this.oauthEpoch = randomUUID()
    this.oauthGenerations.clear()
  }

  oauthGeneration(id: string) {
    this.readForOperation()
    return this.oauthGenerations.get(toOAuthSettingsProviderId(id) ?? id) ?? this.oauthEpoch
  }

  completeOAuth(id: string, generation: string, credential: OAuthCredentials) {
    if (generation !== this.oauthGeneration(id)) throw new Error('Provider credentials changed.')
    return this.mutateCredential(id, 'oauth', { oauth: credential })
  }

  refreshOAuth(
    id: string,
    refresh: (credential: OAuthCredentials) => Promise<OAuthCredentials>,
    admittedCredential?: OAuthCredentials
  ) {
    const providerId = toOAuthSettingsProviderId(id) ?? id
    const generation = this.oauthGeneration(providerId)
    const credential = this.readForOperation().settings.providers?.[providerId]?.oauth
    if (!credential || (admittedCredential && !isDeepStrictEqual(credential, admittedCredential))) {
      throw new Error('Sign in to the provider again.')
    }
    const active = this.refreshing.get(providerId)
    if (active?.generation === generation) return active.promise
    const promise = Promise.resolve()
      .then(() => refresh(credential))
      .catch(() => {
        throw new Error('Provider authorization could not be refreshed.')
      })
      .then((next) => {
        this.completeOAuth(providerId, generation, next)
        return next
      })
      .finally(() => {
        if (this.refreshing.get(providerId)?.promise === promise) this.refreshing.delete(providerId)
      })
    this.refreshing.set(providerId, { generation, promise })
    return promise
  }

  signOutOAuth(id: string) {
    return this.mutateCredential(id, 'oauth', {})
  }

  private save(settings: Settings): CommittedSettings {
    const revision = revisionSchema.parse(this.read().revision + 1)
    if (this.credentials) {
      const split = splitModelCredentials(settings)
      try {
        this.credentials.commit(
          { ...encodePersistedSettings(split.settings), __revision: revision, __encryptedSettings: true },
          split.vault,
          this.writeRecovery
        )
      } catch (error) {
        this.current = undefined
        this.invalidateOAuth()
        throw error
      }
      this.current = this.withCredentialStatus(
        { epoch: this.epoch, revision, settings: split.settings, status: 'ready' },
        split.vault
      )
    } else {
      this.disk.write({ ...encodePersistedSettings(settings), __revision: revision })
      this.current = { epoch: this.epoch, revision, settings, status: 'ready' }
    }
    const snapshot = this.read()
    this.publish(snapshot)
    for (const listener of this.listeners) listener(snapshot)
    return snapshot
  }

  private withCredentialStatus(snapshot: CommittedSettings, vault?: ReturnType<DesktopCredentialStore['read']>) {
    const providerIds = new Set(Object.keys(snapshot.settings.providers ?? {}))
    for (const { id } of snapshot.settings.customProviders ?? []) providerIds.add(id)
    if (providerIds.has('openai')) providerIds.add('openai-responses')
    const status = Object.fromEntries(
      Array.from(providerIds, (id) => {
        const oauthId = toOAuthSettingsProviderId(id) ?? id
        const entry = vault && Object.hasOwn(vault.providers, id) ? vault.providers[id] : undefined
        const custom = vault && Object.hasOwn(vault.defaults, id) ? vault.defaults[id] : undefined
        const oauth = vault && Object.hasOwn(vault.providers, oauthId) ? vault.providers[oauthId].oauth : undefined
        return [
          id,
          {
            apiKey: Boolean(entry?.apiKey ?? custom?.apiKey),
            aws: Boolean((entry?.accessKey ?? custom?.accessKey) && (entry?.secretKey ?? custom?.secretKey)),
            oauth: Boolean(oauth?.accessToken),
          },
        ]
      })
    )
    return { ...snapshot, credentials: status }
  }

  private hydrateProtected(): CommittedSettings {
    const raw = this.disk.read() as { __revision?: number; __encryptedSettings?: boolean } | undefined
    const cursor = { epoch: this.epoch, revision: revisionSchema.safeParse(raw?.__revision).data ?? 0 }
    let settings = createDefaultSettings()
    try {
      this.credentials!.recover(this.writeRecovery)
      const diskSettings = this.disk.read() as typeof raw
      if (diskSettings === undefined) return { ...cursor, settings, status: 'missing' }
      const decoded = decodeDesktopSettings(diskSettings, true)
      settings = stripModelCredentials(decoded)
      const revision = revisionSchema.safeParse(diskSettings?.__revision).data ?? 0
      if (!diskSettings?.__encryptedSettings) {
        const split = splitModelCredentials(decoded)
        settings = split.settings
        this.credentials!.commit(
          { ...encodePersistedSettings(settings), __revision: revision, __encryptedSettings: true },
          split.vault,
          this.writeRecovery
        )
        return this.withCredentialStatus({ ...cursor, revision, settings, status: 'ready' }, split.vault)
      }
      return this.withCredentialStatus({ ...cursor, revision, settings, status: 'ready' }, this.credentials!.read())
    } catch (error) {
      if (error instanceof CredentialStorageError) {
        return { ...cursor, settings, status: 'credentials-blocked', credentialProblem: error.reason }
      }
      return {
        ...cursor,
        settings: { ...createDefaultSettings(), allowReportingAndTracking: false },
        status: 'invalid',
      }
    }
  }

  private hydrate(): CommittedSettings {
    const raw = this.disk.read()
    const revision = revisionSchema.safeParse((raw as { __revision?: unknown } | undefined)?.__revision)
    const cursor = { epoch: this.epoch, revision: revision.success ? revision.data : 0 }
    if (raw === undefined) return { ...cursor, status: 'missing', settings: createDefaultSettings() }
    let settings: Settings
    try {
      settings = decodeDesktopSettings(raw, this.disk.isLegacyProfile())
    } catch {
      return {
        ...cursor,
        status: 'invalid',
        settings: { ...createDefaultSettings(), allowReportingAndTracking: false },
      }
    }
    if ((raw as { __version?: number }).__version !== SETTINGS_PERSIST_VERSION) {
      this.disk.write({ ...encodePersistedSettings(settings), __revision: cursor.revision })
    }
    return { ...cursor, status: 'ready', settings }
  }
}
