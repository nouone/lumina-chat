import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultSettings, encodePersistedSettings } from '@chatbox/core/domain/settings'
import { LIST_PROVIDER_MODELS } from '@shared/provider-discovery'
import { ModelProviderType } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import type { WebContents } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { CredentialStorageError, DesktopCredentialStore } from './desktop-credential-store'
import { DesktopSettingsAuthority } from './desktop-settings'
import { registerProviderDiscoveryHandler } from './provider-discovery-ipc'

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle } }))

const directories: string[] = []
afterEach(() => {
  handle.mockClear()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const key = 'stored-provider-sentinel'
const token = 'mapped-oauth-sentinel'
const fixtureModel = { modelId: 'listed-model', type: 'chat' }
const listing = () => Response.json({ data: [{ id: fixtureModel.modelId }] })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lumina-provider-discovery-'))
  directories.push(dir)
  const customTypes = [
    ModelProviderType.OpenAI,
    ModelProviderType.OpenAIResponses,
    ModelProviderType.Claude,
    ModelProviderType.Gemini,
  ]
  let persisted: unknown = encodePersistedSettings({
    ...createDefaultSettings(),
    providers: {
      openai: { apiKey: key, oauth: { accessToken: token } },
      'openai-responses': {
        activeAuthMode: 'oauth',
        apiHost: 'https://ignored.invalid',
        models: [{ modelId: 'oauth-fallback' }],
      },
      ...Object.fromEntries(
        customTypes.map((type, index) => ['custom-' + index, { apiHost: 'https://custom.invalid', apiKey: key }])
      ),
    },
    customProviders: customTypes.map((type, index) => ({ id: 'custom-' + index, type, name: type, isCustom: true })),
  })
  const vault = new DesktopCredentialStore(dir, {
    isAvailable: () => true,
    encrypt: (value) => Buffer.from(value),
    decrypt: (value) => value.toString(),
  })
  const authority = new DesktopSettingsAuthority(
    {
      read: () => persisted,
      write: (value) => {
        persisted = value
      },
      isLegacyProfile: () => true,
    },
    vault
  )
  const owner = { mainFrame: {} }
  const event = { sender: owner, senderFrame: owner.mainFrame }
  const apiRequest = vi.fn<ModelDependencies['request']['apiRequest']>()
  apiRequest.mockImplementation(async () => listing())
  const dependencies = {
    request: { apiRequest, fetchWithOptions: vi.fn() },
    platformType: 'desktop',
    storage: { saveImage: vi.fn(), getImage: vi.fn() },
    sentry: { captureException: vi.fn(), withScope: vi.fn() },
    getRemoteConfig: vi.fn(),
  } satisfies ModelDependencies
  registerProviderDiscoveryHandler(
    () => owner as unknown as WebContents,
    authority,
    async () => dependencies
  )
  expect(handle).toHaveBeenCalledExactlyOnceWith(LIST_PROVIDER_MODELS, expect.any(Function))
  const invoke = (...args: unknown[]) => handle.mock.calls[0][1](event, ...args)
  return { authority, owner, apiRequest, invoke }
}

it('lists builtin models using the vault while the renderer projection is redacted', async () => {
  const { authority, apiRequest, invoke } = fixture()
  const projection = authority.read()
  expect(projection.credentials?.openai).toMatchObject({ apiKey: true, oauth: true })
  expect(JSON.stringify(projection)).not.toMatch(new RegExp(key + '|' + token))
  await expect(invoke('openai')).resolves.toEqual({ ok: true, models: [fixtureModel] })
  expect(apiRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      url: 'https://api.openai.com/v1/models',
      headers: expect.objectContaining({ Authorization: 'Bearer ' + key }),
    })
  )
})

it('uses the mapped OAuth credential to select the Responses OAuth listing fallback', async () => {
  const { apiRequest, invoke } = fixture()
  await expect(invoke('openai-responses')).resolves.toEqual({
    ok: true,
    models: [{ modelId: 'oauth-fallback' }],
  })
  expect(apiRequest).not.toHaveBeenCalled()
})

it('supports credentialless Ollama on the builtin loopback default', async () => {
  const { apiRequest, invoke } = fixture()
  await expect(invoke('ollama')).resolves.toEqual({ ok: true, models: [fixtureModel] })
  expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://127.0.0.1:11434/v1/models' }))
})

it.each([
  ['custom-0', /\/v1\/models$/, { Authorization: 'Bearer ' + key }, { data: [{ id: 'listed-model' }] }],
  ['custom-1', /\/v1\/models$/, { Authorization: 'Bearer ' + key }, { data: [{ id: 'listed-model' }] }],
  ['custom-2', /\/models\?limit=990$/, { 'x-api-key': key }, { data: [{ id: 'listed-model', type: 'model' }] }],
  [
    'custom-3',
    /\/models\?key=stored-provider-sentinel$/,
    {},
    {
      models: [
        { name: 'models/gemini-listed-model', displayName: 'Listed', supportedGenerationMethods: ['generateContent'] },
      ],
    },
  ],
])('dispatches %s using the committed protocol and endpoint', async (id, path, headers, response) => {
  const { apiRequest, invoke } = fixture()
  apiRequest.mockResolvedValueOnce(Response.json(response))
  await expect(invoke(id)).resolves.toMatchObject({
    ok: true,
    models: [expect.objectContaining({ modelId: id === 'custom-3' ? 'gemini-listed-model' : 'listed-model' })],
  })
  expect(apiRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      url: expect.stringMatching(path),
      headers: expect.objectContaining(headers),
    })
  )
  expect(apiRequest.mock.calls[0][0].url).toContain('https://custom.invalid/')
})

it('rejects extra arguments, draft fields, unknown providers and unauthorized windows and frames', async () => {
  const { authority, owner, apiRequest, invoke } = fixture()
  const read = vi.spyOn(authority, 'readForOperation')
  for (const request of [
    ['openai', 'https://other.invalid'],
    [{ providerId: 'openai', apiHost: 'https://other.invalid' }],
    [{ providerId: 'openai', apiKey: 'draft' }],
  ]) {
    await expect(invoke(...request)).resolves.toEqual({ ok: false, error: 'invalid-request' })
  }
  for (const event of [
    { sender: owner, senderFrame: {} },
    { sender: {}, senderFrame: owner.mainFrame },
  ]) {
    await expect(handle.mock.calls[0][1](event, 'openai')).resolves.toEqual({ ok: false, error: 'unauthorized' })
  }
  expect(read).not.toHaveBeenCalled()
  await expect(invoke('unknown')).resolves.toEqual({ ok: false, error: 'unknown-provider' })
  expect(apiRequest).not.toHaveBeenCalled()
})

it('returns fixed failure codes for upstream errors and unavailable credentials', async () => {
  const { authority, apiRequest, invoke } = fixture()
  apiRequest.mockRejectedValueOnce(new Error('Upstream echoed ' + key))
  await expect(invoke('custom-0')).resolves.toEqual({ ok: false, error: 'discovery-failed' })
  vi.spyOn(authority, 'readForOperation').mockImplementationOnce(() => {
    throw new CredentialStorageError('transaction')
  })
  await expect(invoke('openai')).resolves.toEqual({ ok: false, error: 'credentials-unavailable' })
})
