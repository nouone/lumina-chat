import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultSettings, encodePersistedSettings } from '@chatbox/core/domain/settings'
import { acceptsCredentialBackend, DesktopCredentialStore } from './desktop-credential-store'
import {
  readSanitizedConfig,
  recoverSanitizedConfig,
  retireHistoricalBackups,
  sanitizeConfig,
  selectLegacyRecovery,
} from './desktop-config-backups'
import { DesktopSettingsAuthority } from './desktop-settings'

const key = 'fixture-model-key'
const token = 'fixture-access-token'
const aws = 'fixture-aws-secret'
const initial = encodePersistedSettings({
  ...createDefaultSettings(),
  providers: {
    openai: {
      apiKey: key,
      oauth: { accessToken: token, refreshToken: 'fixture-refresh', extra: { account: 'fixture-account' } },
      concurrencyLimit: 2,
    },
    bedrock: { accessKey: 'fixture-access-key', secretKey: aws, sessionToken: 'fixture-session', region: 'us-east-1' },
  },
  customProviders: [
    {
      id: 'custom-1',
      name: 'Custom',
      isCustom: true,
      type: 'openai' as never,
      defaultSettings: { apiKey: 'fixture-custom-key' },
    },
  ],
})
const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(seed: unknown = initial) {
  const dir = mkdtempSync(join(tmpdir(), 'lumina-protected-settings-'))
  directories.push(dir)
  const file = join(dir, 'config.json')
  writeFileSync(file, JSON.stringify({ settings: seed }))
  const disk = {
    read: () => JSON.parse(readFileSync(file, 'utf8')).settings,
    write: vi.fn((settings: unknown) => writeFileSync(file, JSON.stringify({ settings }))),
    isLegacyProfile: () => true,
  }
  const encryption = {
    isAvailable: vi.fn(() => true),
    encrypt: vi.fn((value: string) => Buffer.from(Uint8Array.from(Buffer.from(value), (byte) => byte ^ 83))),
    decrypt: vi.fn((value: Buffer) => value.map((byte) => byte ^ 83).toString()),
  }
  const publish = vi.fn()
  const open = (checkpoint?: ConstructorParameters<typeof DesktopCredentialStore>[2]) =>
    new DesktopSettingsAuthority(disk, new DesktopCredentialStore(dir, encryption, checkpoint), publish)
  return { dir, file, disk, encryption, open, publish }
}

function expectNoFixtureSecrets(value: unknown) {
  for (const secret of [
    key,
    token,
    aws,
    'fixture-refresh',
    'fixture-custom-key',
    'fixture-session',
    'fixture-account',
  ]) {
    expect(JSON.stringify(value)).not.toContain(secret)
  }
}

it('splits provider families, persists the non-secret projection and recovers on restart', () => {
  const { open, file, dir } = fixture()
  const snapshot = open().read()
  expect(snapshot).toMatchObject({
    status: 'ready',
    credentials: { openai: { apiKey: true, oauth: true }, bedrock: { aws: true } },
    settings: { providers: { bedrock: { region: 'us-east-1' }, openai: { concurrencyLimit: 2 } } },
  })
  expectNoFixtureSecrets(snapshot)
  expectNoFixtureSecrets(readFileSync(file, 'utf8'))
  expect(readFileSync(join(dir, 'model-provider-credentials')).includes(Buffer.from(key))).toBe(false)
  expect(open().readForOperation().settings.providers?.openai?.oauth?.extra).toEqual({ account: 'fixture-account' })
})

it('retains the source for unavailable or locked encryption, then retries', () => {
  const { open, encryption, file, dir } = fixture()
  encryption.isAvailable.mockReturnValue(false)
  const original = readFileSync(file)
  const authority = open()
  expect(authority.read()).toMatchObject({ status: 'credentials-blocked', credentialProblem: 'unavailable' })
  expect(readdirSync(dir)).toEqual(['config.json'])
  encryption.isAvailable.mockReturnValue(true)
  encryption.decrypt.mockImplementationOnce(() => {
    throw new Error(token)
  })
  const blocked = authority.read()
  expect(blocked).toMatchObject({ status: 'credentials-blocked', credentialProblem: 'unreadable' })
  expectNoFixtureSecrets(blocked)
  expect(readFileSync(file)).toEqual(original)
  expect(authority.read().status).toBe('ready')
  expect(acceptsCredentialBackend('linux', 'basic_text')).toBe(false)
  expect(acceptsCredentialBackend('linux', 'unknown')).toBe(false)
  expect(acceptsCredentialBackend('linux', 'gnome_libsecret')).toBe(true)
})

it.each(['staged', 'readback', 'journaled', 'promoted'] as const)(
  'retries a crash at %s without promoting unverified settings',
  (phase) => {
    const { open, publish, file, dir } = fixture()
    const original = readFileSync(file)
    const authority = open((point) => {
      if (point === phase) throw new Error(key)
    })
    expect(authority.read()).toMatchObject({ status: 'credentials-blocked', credentialProblem: 'transaction' })
    expect(publish).not.toHaveBeenCalled()
    expect(readFileSync(file)).toEqual(original)
    if (phase === 'promoted') expect(readdirSync(dir)).not.toContain('model-provider-credentials.stage')
    if (phase === 'staged' || phase === 'readback') {
      expect(readdirSync(dir)).not.toContain('model-provider-credentials.pending')
    }
    expect(open().readForOperation().settings.providers?.openai?.apiKey).toBe(key)
    expectNoFixtureSecrets(readFileSync(file, 'utf8'))
    expect(readdirSync(dir).sort()).toEqual(['config.json', 'model-provider-credentials'])
  }
)

it('holds back a failed write and completes the promoted revision after reopening', () => {
  const { open, disk, publish } = fixture()
  const authority = open()
  const { epoch, revision } = authority.read()
  const expected = { epoch, revision }
  disk.write.mockImplementationOnce(() => {
    throw new Error('simulated config write crash')
  })
  expect(() =>
    authority.commit({
      operation: 'credential',
      expected,
      providerId: 'openai',
      change: { family: 'apiKey', value: 'replacement' },
    })
  ).toThrow('transaction')
  expect(publish).not.toHaveBeenCalled()
  const recovered = open().readForOperation()
  expect(recovered.revision).toBe(expected.revision + 1)
  expect(recovered.settings.providers?.openai?.apiKey).toBe('replacement')
})

it('honors explicit portable export, import, tuple replacement, provider deletion and reset', () => {
  const { open } = fixture()
  const authority = open()
  expectNoFixtureSecrets(authority.exportPortable(false))
  expect(authority.exportPortable(true)).toMatchObject({ providers: { openai: { apiKey: key } } })
  const cursor = () => {
    const { epoch, revision } = authority.read()
    return { epoch, revision }
  }
  authority.commit({
    operation: 'import',
    expected: cursor(),
    credentials: false,
    settings: { providers: { openai: { apiKey: 'ignored-key', apiHost: 'https://fixture.invalid' } } },
  })
  expect(authority.readForOperation().settings.providers).toEqual({
    openai: expect.objectContaining({ apiKey: key, apiHost: 'https://fixture.invalid' }),
  })
  authority.commit({
    operation: 'import',
    expected: cursor(),
    credentials: true,
    settings: { openaiKey: 'legacy-import' },
  })
  expect(authority.readForOperation().settings.providers?.openai?.apiKey).toBe('legacy-import')
  authority.commit({
    operation: 'credential',
    expected: cursor(),
    providerId: 'bedrock',
    change: { family: 'aws', value: { accessKey: 'new-access', secretKey: 'new-secret', sessionToken: 'new-session' } },
  })
  authority.commit({
    operation: 'credential',
    expected: cursor(),
    providerId: 'bedrock',
    change: { family: 'aws', value: { accessKey: 'second-access', secretKey: 'second-secret' } },
  })
  expect(authority.readForOperation().settings.providers?.bedrock).toMatchObject({
    accessKey: 'second-access',
    secretKey: 'second-secret',
  })
  expect(authority.readForOperation().settings.providers?.bedrock?.sessionToken).toBeUndefined()
  expect(() => authority.commit({ operation: 'import', expected: cursor(), credentials: true, settings: [] })).toThrow()
  authority.commit({ operation: 'reset', expected: cursor() })
  expect(JSON.stringify(open().exportPortable(true))).not.toContain('legacy-import')
})

it('serializes mapped refresh and prevents sign-out from losing to an in-flight refresh', async () => {
  const { open } = fixture()
  const authority = open()
  let finish!: (record: { accessToken: string }) => void
  const refresh = vi.fn(
    () =>
      new Promise<{ accessToken: string }>((resolve) => {
        finish = resolve
      })
  )
  const first = authority.refreshOAuth('openai-responses', refresh)
  const second = authority.refreshOAuth('openai', refresh)
  expect(second).toBe(first)
  await Promise.resolve()
  authority.signOutOAuth('openai')
  finish({ accessToken: 'late-token' })
  await expect(first).rejects.toThrow('changed')
  expect(refresh).toHaveBeenCalledOnce()
  expect(open().readForOperation().settings.providers?.openai).toMatchObject({ apiKey: key })
  expect(open().readForOperation().settings.providers?.openai?.oauth).toBeUndefined()
})

it('selects a single historical source before promotion without rewriting it', () => {
  const { dir } = fixture()
  const corrupt = join(dir, 'corrupt.json')
  const newest = join(dir, 'newest.json')
  const older = join(dir, 'older.json')
  writeFileSync(corrupt, '{')
  writeFileSync(newest, JSON.stringify({ settings: { openaiKey: key } }))
  writeFileSync(older, JSON.stringify({ settings: { claudeApiKey: 'never-merge-this-key' } }))
  const original = readFileSync(newest)
  expect(selectLegacyRecovery([corrupt, newest, older])).toEqual({ settings: { openaiKey: key } })
  expect(readFileSync(newest)).toEqual(original)
})

it('retires only after a verified baseline, retries rewrite and removal, and rejects plaintext restore candidates', () => {
  const { dir, open, file } = fixture()
  const old = join(dir, 'config-backup-2026-12-01T00_00_00.000Z.json')
  const corrupt = join(dir, 'config-backup-2026-12-02T00_00_00.000Z.json')
  writeFileSync(old, JSON.stringify({ settings: { openaiKey: key, model: 'old-model' }, configVersion: 9 }))
  writeFileSync(corrupt, '{')
  expect(() => retireHistoricalBackups(file, [old, corrupt])).toThrow()
  expect(readFileSync(old, 'utf8')).toContain(key)
  const authority = open()
  expect(authority.read().status).toBe('ready')
  expect(
    retireHistoricalBackups(file, [old, corrupt], () => {
      throw new Error('crash')
    })
  ).toEqual({ pending: true })
  expect(() => readSanitizedConfig(old)).toThrow()
  expect(() => readSanitizedConfig(corrupt)).toThrow()
  expect(retireHistoricalBackups(file, [old, corrupt])).toEqual({ pending: false })
  expect(readSanitizedConfig(old)).toMatchObject({ configVersion: 9, settings: { model: 'old-model' } })
  expectNoFixtureSecrets(readFileSync(old, 'utf8'))
  expect(readdirSync(dir)).not.toContain('config-backup-2026-12-02T00_00_00.000Z.json')
  const { epoch, revision } = authority.read()
  authority.commit({
    operation: 'credential',
    expected: { epoch, revision },
    providerId: 'openai',
    change: { family: 'apiKey', value: null },
  })
  writeFileSync(file, '{')
  writeFileSync(corrupt, '{')
  const plaintext = join(dir, 'config-backup-2026-12-03T00_00_00.000Z.json')
  writeFileSync(plaintext, JSON.stringify({ settings: { openaiKey: key } }))
  expect(recoverSanitizedConfig(file, [plaintext, corrupt, old], true)).toBe(old)
  expect(open().readForOperation().settings.providers?.openai?.apiKey).toBeUndefined()
  rmSync(join(dir, 'model-provider-credentials'))
  expect(open().readForOperation().settings.providers?.openai?.apiKey).toBeUndefined()
  expectNoFixtureSecrets(sanitizeConfig({ settings: initial, id: randomUUID() }))
})
