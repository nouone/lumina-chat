import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  futimesSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ProviderSettingsSchema } from '@chatbox/core/domain/settings'
import type { ProviderSettings, Settings } from '@shared/types'
import { z } from 'zod'

const secrets = ProviderSettingsSchema.pick({
  apiKey: true,
  accessKey: true,
  secretKey: true,
  sessionToken: true,
  oauth: true,
})
export type ProviderSecrets = z.infer<typeof secrets>
const vaultSchema = z.object({
  generation: z.string().uuid(),
  providers: z.record(z.string(), secrets),
  defaults: z.record(z.string(), secrets),
})
export type CredentialVault = z.infer<typeof vaultSchema>

const credentialFields = ['apiKey', 'accessKey', 'secretKey', 'sessionToken', 'oauth'] as const
const flatKeys = [
  'openaiKey',
  'azureApikey',
  'chatglmApiKey',
  'claudeApiKey',
  'geminiAPIKey',
  'groqAPIKey',
  'deepseekAPIKey',
  'siliconCloudKey',
  'perplexityApiKey',
  'xAIKey',
]

export function stripModelCredentials(settings: Settings): Settings {
  const projection = structuredClone(settings)
  for (const key of flatKeys) delete (projection as Record<string, unknown>)[key]
  function strip(config: ProviderSettings) {
    for (const field of credentialFields) delete config[field]
  }
  for (const config of Object.values(projection.providers ?? {})) strip(config)
  for (const provider of projection.customProviders ?? []) {
    delete (provider as unknown as Record<string, unknown>).key
    if (provider.defaultSettings) strip(provider.defaultSettings)
  }
  return projection
}

export function splitModelCredentials(settings: Settings): { settings: Settings; vault: CredentialVault } {
  function entries(configs: Iterable<readonly [string, ProviderSettings]>): Record<string, ProviderSecrets> {
    return Object.fromEntries(
      Array.from(
        configs,
        ([id, config]) =>
          [
            id,
            Object.fromEntries(
              credentialFields.filter((field) => config[field] !== undefined).map((field) => [field, config[field]])
            ),
          ] as const
      ).filter(([, entry]) => Object.keys(entry).length > 0)
    )
  }
  return {
    settings: stripModelCredentials(settings),
    vault: {
      generation: randomUUID(),
      providers: entries(Object.entries(settings.providers ?? {})),
      defaults: entries(
        (settings.customProviders ?? []).map((provider) => [provider.id, provider.defaultSettings ?? {}])
      ),
    },
  }
}

export function attachModelCredentials(settings: Settings, vault: CredentialVault): Settings {
  const resolved = structuredClone(settings)
  for (const [id, config] of Object.entries(resolved.providers ?? {})) Object.assign(config, vault.providers[id])
  for (const provider of resolved.customProviders ?? []) {
    if (Object.hasOwn(vault.defaults, provider.id)) {
      provider.defaultSettings = { ...provider.defaultSettings, ...vault.defaults[provider.id] }
    }
  }
  return resolved
}

export interface CredentialEncryption {
  isAvailable(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

export function acceptsCredentialBackend(platform: string, backend: string) {
  return platform !== 'linux' || ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(backend)
}

export class CredentialStorageError extends Error {
  constructor(readonly reason: 'unavailable' | 'unreadable' | 'transaction') {
    super(
      {
        unavailable: 'Unlock or configure the operating system credential store and retry.',
        unreadable: 'Provider credentials could not be read from the operating system credential store.',
        transaction: 'The provider settings transaction could not be completed. Retry to recover it.',
      }[reason]
    )
  }
}

/** Flush the contents before replacing the destination. Temporary files contain only the supplied bytes. */
export function replaceFile(destination: string, contents: string | Buffer, times?: { atime: Date; mtime: Date }) {
  const temporary = `${destination}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, typeof contents === 'string' ? contents : new Uint8Array(contents))
      if (times) futimesSync(fd, times.atime, times.mtime)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, destination)
  } catch (error) {
    removeFile(temporary)
    throw error
  }
}

function removeFile(path: string) {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function readFile(path: string): Buffer | undefined {
  try {
    return readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const digest = (value: Buffer) => createHash('sha256').update(new Uint8Array(value)).digest('hex')
type Checkpoint = 'staged' | 'readback' | 'journaled' | 'promoted'
const journalSchema = z.object({ digest: z.string(), settings: z.record(z.string(), z.unknown()) })

/** Ciphertext replacement is the commit point. A matching journal can finish the config write after a crash. */
export class DesktopCredentialStore {
  private readonly live: string
  private readonly stage: string
  private readonly journal: string

  constructor(
    directory: string,
    private readonly encryption: CredentialEncryption,
    private readonly checkpoint: (point: Checkpoint) => void = () => {}
  ) {
    this.live = join(directory, 'model-provider-credentials')
    this.stage = this.live + '.stage'
    this.journal = this.live + '.pending'
  }

  private decode(bytes: Buffer) {
    if (!this.encryption.isAvailable()) throw new CredentialStorageError('unavailable')
    try {
      return vaultSchema.parse(JSON.parse(this.encryption.decrypt(bytes)))
    } catch {
      throw new CredentialStorageError('unreadable')
    }
  }

  read(): CredentialVault | undefined {
    const bytes = readFile(this.live)
    return bytes && this.decode(bytes)
  }

  recover(writeSettings: (settings: Record<string, unknown>) => void) {
    try {
      const pending = readFile(this.journal)
      if (pending) {
        const journal = journalSchema.parse(JSON.parse(pending.toString()))
        const live = readFile(this.live)
        if (live && digest(live) === journal.digest) {
          this.decode(live)
          writeSettings(journal.settings)
        }
        removeFile(this.journal)
      }
      removeFile(this.stage)
    } catch (error) {
      if (error instanceof CredentialStorageError) throw error
      throw new CredentialStorageError('transaction')
    }
  }

  commit(
    settings: Record<string, unknown>,
    vault: CredentialVault,
    writeSettings: (settings: Record<string, unknown>) => void
  ) {
    if (!this.encryption.isAvailable()) throw new CredentialStorageError('unavailable')
    try {
      const payload = JSON.stringify(vault)
      replaceFile(this.stage, this.encryption.encrypt(payload))
      this.checkpoint('staged')
      const bytes = readFileSync(this.stage)
      if (!isDeepStrictEqual(this.decode(bytes), JSON.parse(payload))) throw new CredentialStorageError('unreadable')
      this.checkpoint('readback')
      replaceFile(this.journal, JSON.stringify({ digest: digest(bytes), settings }))
      this.checkpoint('journaled')
      renameSync(this.stage, this.live)
      this.checkpoint('promoted')
      writeSettings(settings)
      removeFile(this.journal)
    } catch (error) {
      if (error instanceof CredentialStorageError) throw error
      throw new CredentialStorageError('transaction')
    }
  }
}
