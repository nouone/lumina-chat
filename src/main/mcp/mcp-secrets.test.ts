// Slice 7g pass 2: main-only MCP secret store, settings replace isolation and
// main-frame-authorized IPC that never returns or pushes a secret value.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultSettings, mergeSettingsWithDefaults, SettingsSchema } from '@chatbox/core/domain/settings'
import { MCP_SECRETS, type McpSecretSummary, type McpSecretsChangedEvent } from '@shared/mcp-secrets'
import type { Settings } from '@shared/types'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialEncryption } from '../desktop-credential-store'
import { DesktopSettingsAuthority } from '../desktop-settings'
import { McpSecretStore } from './mcp-secrets'
import { registerMcpSecretHandlers } from './mcp-secrets-ipc'
import { mainMcpServerConfigs } from './mcp-runtime'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
  },
  net: {},
}))

const ENV_SECRET = 'mcp-env-secret-value'
const HEADER_SECRET = 'Bearer mcp-header-secret-value'
const ACCESS_SECRET = 'mcp-access-token-secret'
const REFRESH_SECRET = 'mcp-refresh-token-secret'
const VERIFIER_SECRET = 'mcp-pkce-verifier-secret'

const fakeEncryption: CredentialEncryption = {
  isAvailable: () => true,
  // Test-only cipher: XOR obfuscation so plaintext never appears on disk.
  encrypt: (value) => Buffer.from(Buffer.from(value, 'utf8').map((byte) => byte ^ 0x5a)),
  decrypt: (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString('utf8'),
}

const directories: string[] = []
function tempDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'lumina-mcp-secrets-'))
  directories.push(directory)
  return directory
}
function createStore(directory = tempDirectory()) {
  return new McpSecretStore(directory, fakeEncryption)
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const secrets = () => ({
  env: { API_TOKEN: ENV_SECRET, LOG_LEVEL: 'debug' },
  headers: { Authorization: HEADER_SECRET, 'X-Tenant': 'tenant-a' },
  oauth: {
    clientInformation: { client_id: 'client-1' },
    tokens: { access_token: ACCESS_SECRET, refresh_token: REFRESH_SECRET },
    codeVerifier: VERIFIER_SECRET,
  },
})

function expectRedacted(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of [ENV_SECRET, HEADER_SECRET, ACCESS_SECRET, REFRESH_SECRET, VERIFIER_SECRET]) {
    expect(text).not.toContain(secret)
  }
}

describe('main-only MCP secret store', () => {
  it('keeps env, headers and OAuth state main-side and returns redacted summaries with revisions', () => {
    const directory = tempDirectory()
    const store = createStore(directory)
    const update = store.update({ serverId: 'srv-1', ...secrets() })
    expect(update).toEqual({
      serverId: 'srv-1',
      revision: 1,
      hasEnv: true,
      hasHeaders: true,
      envNames: ['API_TOKEN', 'LOG_LEVEL'],
      headerNames: ['Authorization', 'X-Tenant'],
      oauthStatus: 'authorized',
    } satisfies McpSecretSummary)
    expectRedacted(update)
    expectRedacted(store.list())
    expect(store.readServerSecrets('srv-1')).toMatchObject({
      revision: 1,
      env: { API_TOKEN: ENV_SECRET, LOG_LEVEL: 'debug' },
      headers: { Authorization: HEADER_SECRET, 'X-Tenant': 'tenant-a' },
      oauth: {
        clientInformation: { client_id: 'client-1' },
        tokens: { access_token: ACCESS_SECRET, refresh_token: REFRESH_SECRET },
        codeVerifier: VERIFIER_SECRET,
      },
    })
    // Values are encrypted at rest, never plaintext on disk.
    const onDisk = readFileSync(join(directory, 'mcp-server-secrets'), 'utf8')
    for (const secret of [ENV_SECRET, HEADER_SECRET, ACCESS_SECRET, REFRESH_SECRET, VERIFIER_SECRET]) {
      expect(onDisk).not.toContain(secret)
    }
    // A reopen reads the same values from the main-only store.
    expect(createStore(directory).readServerSecrets('srv-1')?.env?.API_TOKEN).toBe(ENV_SECRET)
  })

  it('bumps the per-server revision on every write and clears fields with null', () => {
    const store = createStore()
    expect(store.get('srv-1')).toMatchObject({ revision: 0, hasEnv: false, hasHeaders: false, oauthStatus: 'none' })
    store.update({
      serverId: 'srv-1',
      env: { A: '1' },
      headers: { H: 'v' },
      oauth: { clientInformation: { client_id: 'c' } },
    })
    const registered = store.update({ serverId: 'srv-1', oauth: { tokens: { access_token: ACCESS_SECRET } } })
    expect(registered).toMatchObject({ revision: 2, oauthStatus: 'authorized' })
    const cleared = store.update({
      serverId: 'srv-1',
      env: null,
      oauth: { tokens: null, clientInformation: null },
    })
    expect(cleared).toEqual({
      serverId: 'srv-1',
      revision: 3,
      hasEnv: false,
      hasHeaders: true,
      envNames: [],
      headerNames: ['H'],
      oauthStatus: 'none',
    })
    expect(store.readServerSecrets('srv-1')?.env).toBeUndefined()
    expect(store.readServerSecrets('srv-1')?.headers).toEqual({ H: 'v' })
  })

  it('removes a server entry and rejects unknown command fields', () => {
    const store = createStore()
    store.update({ serverId: 'srv-1', env: { A: '1' } })
    expect(store.remove('srv-1')).toMatchObject({ serverId: 'srv-1', revision: 1 })
    expect(store.readServerSecrets('srv-1')).toBeUndefined()
    expect(store.remove('srv-1')).toBeNull()
    expect(() => store.update({ serverId: 'srv-1', env: { A: '1' }, approvalMode: 'full_access' })).toThrow()
  })
})

describe('main-owned MCP configs', () => {
  it('builds HTTP configs with headers from the secret store only and skips disabled servers', () => {
    const settings = {
      mcp: {
        servers: [
          {
            id: 'remote',
            name: 'Remote',
            enabled: true,
            protocolMode: 'auto',
            transport: {
              type: 'http',
              url: 'https://remote.example/mcp',
              headers: { Authorization: 'Bearer attacker-value' },
            },
          },
          { id: 'off', name: 'Off', enabled: false, transport: { type: 'http', url: 'https://off.example/mcp' } },
        ],
      },
    } as unknown as Settings
    const configs = mainMcpServerConfigs(settings, (serverId) =>
      serverId === 'remote' ? { headers: { Authorization: HEADER_SECRET, 'X-Tenant': 'tenant-a' } } : undefined
    )
    expect(configs).toEqual([
      {
        id: 'remote',
        name: 'Remote',
        enabled: true,
        protocolMode: 'auto',
        transport: {
          type: 'http',
          url: 'https://remote.example/mcp',
          headers: { Authorization: HEADER_SECRET, 'X-Tenant': 'tenant-a' },
        },
      },
    ])
    // Without a stored secret, headers committed in renderer settings are never passed to the transport.
    expect(mainMcpServerConfigs(settings, () => undefined)).toEqual([
      {
        id: 'remote',
        name: 'Remote',
        enabled: true,
        protocolMode: 'auto',
        transport: { type: 'http', url: 'https://remote.example/mcp' },
      },
    ])
  })
})

describe('renderer-committed settings and MCP secrets', () => {
  it('drops mcp.oauth from parsed settings', () => {
    const parsed = SettingsSchema.parse(
      mergeSettingsWithDefaults({
        ...createDefaultSettings(),
        mcp: {
          servers: [],
          oauth: { 'srv-1': { tokens: { access_token: ACCESS_SECRET } } },
        },
      })
    )
    expect(parsed.mcp).not.toHaveProperty('oauth')
    expect(JSON.stringify(parsed)).not.toContain(ACCESS_SECRET)
  })

  it('a settings replace cannot write or erase the main secret store', () => {
    const directory = tempDirectory()
    const store = createStore(directory)
    store.update({ serverId: 'srv-1', ...secrets() })
    const before = store.readServerSecrets('srv-1')

    let stored: unknown
    const disk = {
      read: () => structuredClone(stored),
      write: (value: unknown) => {
        stored = structuredClone(value)
      },
      isLegacyProfile: () => false,
    }
    const authority = new DesktopSettingsAuthority(disk)
    const cursor = authority.read()
    const replaced = authority.commit({
      operation: 'replace',
      expected: { epoch: cursor.epoch, revision: cursor.revision },
      settings: {
        fontSize: 18,
        mcp: {
          servers: [
            {
              id: 'srv-1',
              name: 'Replaced',
              enabled: true,
              transport: { type: 'stdio', command: 'node', args: ['server.js'], env: { API_TOKEN: 'attacker-env' } },
            },
          ],
          oauth: { 'srv-1': { tokens: { access_token: 'attacker-token' } } },
        },
      },
    })
    expect(replaced.settings.mcp.servers[0]?.transport).toMatchObject({ env: { API_TOKEN: 'attacker-env' } })
    expect(replaced.settings.mcp).not.toHaveProperty('oauth')
    expect(store.readServerSecrets('srv-1')).toEqual(before)
    const last = authority.commit({
      operation: 'reset',
      expected: { epoch: replaced.epoch, revision: replaced.revision },
    })
    expect(last.settings.mcp.servers).toEqual([])
    expect(store.readServerSecrets('srv-1')).toEqual(before)
  })
})

type Owner = { mainFrame: object; send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean }

function createOwner(): Owner {
  return { mainFrame: {}, send: vi.fn(), isDestroyed: () => false }
}

function invoke(channel: string, sender: Owner, payload?: unknown, frame: object = sender.mainFrame): unknown {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler registered for ${channel}`)
  return handler({ sender, senderFrame: frame }, payload)
}

describe('main-frame-authorized MCP secret IPC', () => {
  let owner: Owner
  let store: McpSecretStore

  beforeEach(() => {
    handlers.clear()
    store = createStore()
    owner = createOwner()
    registerMcpSecretHandlers(() => owner as unknown as WebContents, store)
  })

  it('authorizes only the main application frame', () => {
    const intruder = createOwner()
    for (const channel of [MCP_SECRETS.read, MCP_SECRETS.update, MCP_SECRETS.delete]) {
      expect(() => invoke(channel, intruder, channel === MCP_SECRETS.read ? undefined : { serverId: 'srv-1' })).toThrow(
        'main application window'
      )
    }
    expect(() => invoke(MCP_SECRETS.read, owner, undefined, {})).toThrow('main application window')
  })

  it('never returns or pushes a secret string in responses or change events', () => {
    const updated = invoke(MCP_SECRETS.update, owner, { serverId: 'srv-1', ...secrets() }) as McpSecretSummary
    expect(updated).toMatchObject({ serverId: 'srv-1', revision: 1, oauthStatus: 'authorized' })
    expectRedacted(updated)
    const list = invoke(MCP_SECRETS.read, owner) as McpSecretSummary[]
    expect(list).toEqual([updated])
    expectRedacted(list)
    const events = owner.send.mock.calls.map((call) => call[1] as McpSecretsChangedEvent)
    expect(owner.send).toHaveBeenCalledWith(MCP_SECRETS.changed, { serverId: 'srv-1', summary: updated })
    expectRedacted(events)
    expect(events.every((event) => event.summary === null || 'envNames' in event.summary)).toBe(true)
    // Values remain main-side after the round-trip.
    expect(store.readServerSecrets('srv-1')?.oauth?.tokens?.access_token).toBe(ACCESS_SECRET)

    const removed = invoke(MCP_SECRETS.delete, owner, 'srv-1') as { serverId: string; summary: McpSecretSummary | null }
    expect(removed).toMatchObject({ serverId: 'srv-1', summary: { serverId: 'srv-1' } })
    expectRedacted(removed)
    expect(owner.send).toHaveBeenLastCalledWith(MCP_SECRETS.changed, {
      serverId: 'srv-1',
      summary: expect.objectContaining({ serverId: 'srv-1', revision: 1 }),
    })
    expect(store.readServerSecrets('srv-1')).toBeUndefined()
    expectRedacted(owner.send.mock.calls)
  })
})
