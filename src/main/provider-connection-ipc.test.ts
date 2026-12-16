import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultSettings, encodePersistedSettings } from '@chatbox/core/domain/settings'
import {
  CANCEL_MODEL_CONNECTION,
  MODEL_CONNECTION_PROGRESS,
  type ModelConnectionTestState,
  TEST_MODEL_CONNECTION,
} from '@shared/provider-connection'
import { type Config, ModelProviderType } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { embed } from 'ai'
import type { WebContents } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { CredentialStorageError, DesktopCredentialStore } from './desktop-credential-store'
import { DesktopSettingsAuthority } from './desktop-settings'
import { registerProviderConnectionHandler } from './provider-connection-ipc'

const { handle, getModel } = vi.hoisted(() => ({ handle: vi.fn(), getModel: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle } }))
vi.mock('@shared/models', () => ({ getModel }))
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>()
  return { ...actual, embed: vi.fn() }
})

const directories: string[] = []
afterEach(() => {
  handle.mockClear()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const key = 'connection-test-provider-key'
const token = 'connection-test-oauth-token'
const replacedToken = 'connection-test-replaced-token'

function fakeModel(overrides: Record<string, unknown> = {}) {
  return {
    chat: vi.fn().mockResolvedValue({}),
    paint: vi.fn().mockResolvedValue(['data:image/png;base64,fixture']),
    getTextEmbeddingModel: vi.fn().mockReturnValue({}),
    ...overrides,
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lumina-provider-connection-'))
  directories.push(dir)
  let persisted: unknown = encodePersistedSettings({
    ...createDefaultSettings(),
    providers: {
      openai: { apiKey: key, oauth: { accessToken: token }, useProxy: true, apiHost: 'http://localhost:8188' },
    },
    customProviders: [{ id: 'custom-0', type: ModelProviderType.OpenAI, name: 'Custom', isCustom: true }],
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
  const owner = { mainFrame: {}, send: vi.fn() }
  const event = { sender: owner, senderFrame: owner.mainFrame }
  const createDependencies = vi.fn(
    async () =>
      ({
        request: { apiRequest: vi.fn(), fetchWithOptions: vi.fn() },
        platformType: 'desktop',
        storage: { saveImage: vi.fn(), getImage: vi.fn() },
        sentry: { captureException: vi.fn(), withScope: vi.fn() },
        getRemoteConfig: vi.fn(),
      }) satisfies ModelDependencies
  )
  const getConfig = vi.fn(() => ({}) as Config)
  getModel.mockReset()
  getModel.mockImplementation(() => fakeModel())
  registerProviderConnectionHandler(() => owner as unknown as WebContents, authority, createDependencies, getConfig)
  const invoke = (channel: string, ...args: unknown[]) => {
    const call = handle.mock.calls.find((entry) => entry[0] === channel)
    if (!call) throw new Error(`No handler registered for ${channel}`)
    return (call[1] as (...handlerArgs: unknown[]) => Promise<unknown>)(event, ...args)
  }
  const handlerFor = (channel: string) => {
    const call = handle.mock.calls.find((entry) => entry[0] === channel)
    if (!call) throw new Error(`No handler registered for ${channel}`)
    return call[1] as (...handlerArgs: unknown[]) => Promise<unknown>
  }
  return { authority, owner, createDependencies, getConfig, invoke, handlerFor }
}

it('runs the capability sequence against main-resolved credentials with mediated progress', async () => {
  const { owner, createDependencies, getConfig, invoke } = fixture()
  const result = await invoke(TEST_MODEL_CONNECTION, {
    operationId: 'op-capabilities',
    providerId: 'openai',
    modelId: 'gpt-test',
    modelType: 'chat',
  })
  expect(result).toEqual({
    ok: true,
    state: {
      testing: false,
      basicTest: { status: 'success' },
      visionTest: { status: 'success' },
      toolTest: { status: 'success' },
    },
  })
  // Main resolved the vault credentials; the renderer sent identity only.
  expect(getModel).toHaveBeenCalledWith(
    expect.objectContaining({ provider: 'openai', modelId: 'gpt-test' }),
    expect.objectContaining({
      providers: expect.objectContaining({
        openai: expect.objectContaining({ apiKey: key, oauth: expect.objectContaining({ accessToken: token }) }),
      }),
    }),
    expect.anything(),
    expect.anything()
  )
  expect(createDependencies).toHaveBeenCalledOnce()
  expect(getConfig).toHaveBeenCalledOnce()
  // Progress stays bound to the initiating operation.
  const progress = owner.send.mock.calls.filter((call) => call[0] === MODEL_CONNECTION_PROGRESS)
  expect(progress).toHaveLength(5)
  for (const [, payload] of progress) {
    expect(payload).toMatchObject({ operationId: 'op-capabilities' })
  }
  expect(progress.at(-1)?.[1]).toEqual({
    operationId: 'op-capabilities',
    state: {
      testing: false,
      basicTest: { status: 'success' },
      visionTest: { status: 'success' },
      toolTest: { status: 'success' },
    },
  })
})

it('cancels a ping through the cancel channel bound to the operation', async () => {
  const { invoke } = fixture()
  const chat = vi.fn().mockImplementation(
    (_messages: unknown, options: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('probe aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => reject(new Error('probe aborted')))
      })
  )
  getModel.mockImplementation(() => fakeModel({ chat }))
  const pending = invoke(TEST_MODEL_CONNECTION, {
    operationId: 'op-cancel',
    providerId: 'openai',
    modelId: 'gpt-test',
    mode: 'ping',
  })
  expect(invoke(CANCEL_MODEL_CONNECTION, 'op-cancel')).toEqual({ ok: true })
  await expect(pending).resolves.toEqual({
    ok: true,
    state: { testing: false, basicTest: { status: 'error', error: 'probe aborted' } },
  })
  expect(chat).toHaveBeenCalledWith(
    [{ role: 'user', content: 'Hi' }],
    expect.objectContaining({ onResultChange: undefined, signal: expect.any(AbortSignal) })
  )
})

it('validates cancel requests and ignores unknown operation ids', () => {
  const { handlerFor, invoke } = fixture()
  expect(invoke(CANCEL_MODEL_CONNECTION, 'op-unknown')).toEqual({ ok: true })
  expect(handlerFor(CANCEL_MODEL_CONNECTION)({ sender: {}, senderFrame: {} }, 'op-unknown')).toEqual({
    ok: false,
    error: 'unauthorized',
  })
  expect(invoke(CANCEL_MODEL_CONNECTION, 42)).toEqual({ ok: false, error: 'invalid-request' })
  expect(invoke(CANCEL_MODEL_CONNECTION, 'op-unknown', 'extra')).toEqual({
    ok: false,
    error: 'invalid-request',
  })
})

it('runs the mode-specific ping, embedding and image fixtures', async () => {
  const { invoke } = fixture()
  // Ping with the vision fixture
  const pingChat = vi.fn().mockResolvedValue({})
  getModel.mockImplementation(() => fakeModel({ chat: pingChat }))
  await expect(
    invoke(TEST_MODEL_CONNECTION, {
      operationId: 'op-ping-vision',
      providerId: 'openai',
      modelId: 'gpt-test',
      mode: 'ping',
      vision: true,
    })
  ).resolves.toEqual({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  expect(pingChat).toHaveBeenCalledWith(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What color is in this image?' },
          { type: 'image', image: expect.stringContaining('data:image/png;base64,') },
        ],
      },
    ],
    { onResultChange: expect.any(Function), signal: expect.any(AbortSignal) }
  )

  // Embedding probe without chat probes
  const chat = vi.fn()
  const getTextEmbeddingModel = vi.fn().mockReturnValue({})
  getModel.mockImplementation(() => fakeModel({ chat, getTextEmbeddingModel }))
  // The probe reads only `embedding`; the rest of EmbedResult is unused here.
  vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2, 0.3] } as Awaited<ReturnType<typeof embed>>)
  await expect(
    invoke(TEST_MODEL_CONNECTION, {
      operationId: 'op-embedding',
      providerId: 'openai',
      modelId: 'embed-test',
      modelType: 'embedding',
    })
  ).resolves.toEqual({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  expect(chat).not.toHaveBeenCalled()
  expect(vi.mocked(embed)).toHaveBeenCalledWith(
    expect.objectContaining({
      value: 'Embedding connection test.',
      maxRetries: 0,
      abortSignal: expect.any(AbortSignal),
    })
  )

  // Image probe with the local quick-check branch
  const paint = vi.fn().mockResolvedValue(['data:image/png;base64,fixture'])
  getModel.mockImplementation(() => fakeModel({ paint }))
  await expect(
    invoke(TEST_MODEL_CONNECTION, {
      operationId: 'op-image',
      providerId: 'openai',
      modelId: 'image-test',
      modelType: 'image',
    })
  ).resolves.toEqual({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  expect(paint).toHaveBeenCalledWith(
    { prompt: 'A simple blue square on a white background.', num: 1, quickCheck: true },
    expect.any(AbortSignal)
  )
})

it('redacts credential values echoed by upstream error bodies, including progress', async () => {
  const { owner, invoke } = fixture()
  getModel.mockImplementation(() =>
    fakeModel({ chat: vi.fn().mockRejectedValue(new Error(`401 unauthorized for ${key}; token ${token}`)) })
  )
  const result = await invoke(TEST_MODEL_CONNECTION, {
    operationId: 'op-redact',
    providerId: 'openai',
    modelId: 'gpt-test',
  })
  expect(result).toMatchObject({ ok: true })
  const state = (result as { ok: true; state: ModelConnectionTestState }).state
  // A failed basic probe skips the vision/tool probes, exactly as today.
  expect(state.basicTest?.error).toContain('***')
  expect(state.visionTest?.status).toBe('pending')
  expect(state.toolTest?.status).toBe('pending')
  expect(JSON.stringify(result)).not.toContain(key)
  expect(JSON.stringify(result)).not.toContain(token)
  for (const [, payload] of owner.send.mock.calls.filter((call) => call[0] === MODEL_CONNECTION_PROGRESS)) {
    expect(JSON.stringify(payload)).not.toContain(key)
    expect(JSON.stringify(payload)).not.toContain(token)
  }
})

it('admits credentialless providers and a blocked vault fails safely', async () => {
  const { authority, invoke } = fixture()
  await expect(
    invoke(TEST_MODEL_CONNECTION, { operationId: 'op-nokey', providerId: 'ollama', modelId: 'llama-test' })
  ).resolves.toMatchObject({ ok: true })
  expect(getModel).toHaveBeenCalledWith(
    expect.objectContaining({ provider: 'ollama', modelId: 'llama-test' }),
    expect.anything(),
    expect.anything(),
    expect.anything()
  )
  vi.spyOn(authority, 'readForOperation').mockImplementationOnce(() => {
    throw new CredentialStorageError('transaction')
  })
  await expect(
    invoke(TEST_MODEL_CONNECTION, { operationId: 'op-blocked', providerId: 'openai', modelId: 'gpt-test' })
  ).resolves.toEqual({ ok: false, error: 'credentials-unavailable' })
})

it('pins the admitted OAuth credential when it is replaced or cleared during the probe', async () => {
  const { authority, invoke } = fixture()

  // Replace during refresh: the admitted operation keeps the token it was pinned with.
  const replacing = invoke(TEST_MODEL_CONNECTION, {
    operationId: 'op-oauth-replace',
    providerId: 'openai',
    modelId: 'gpt-test',
  })
  authority.completeOAuth('openai', authority.oauthGeneration('openai'), { accessToken: replacedToken })
  await expect(replacing).resolves.toMatchObject({ ok: true })
  expect(getModel.mock.calls[0]?.[1]).toMatchObject({
    providers: { openai: { oauth: { accessToken: token } } },
  })

  // Clear during the next probe: the replacement credential was admitted first.
  const clearing = invoke(TEST_MODEL_CONNECTION, {
    operationId: 'op-oauth-clear',
    providerId: 'openai',
    modelId: 'gpt-test',
  })
  authority.signOutOAuth('openai')
  await expect(clearing).resolves.toMatchObject({ ok: true })
  expect(getModel.mock.calls[1]?.[1]).toMatchObject({
    providers: { openai: { oauth: { accessToken: replacedToken } } },
  })
})

it('rejects extra arguments, draft fields, unknown providers and unauthorized windows and frames', async () => {
  const { authority, createDependencies, handlerFor, invoke } = fixture()
  const read = vi.spyOn(authority, 'readForOperation')
  for (const request of [
    { operationId: 'op-x', providerId: 'openai', modelId: 'gpt-test', apiKey: 'draft' },
    { operationId: 'op-x', providerId: 'openai', modelId: 'gpt-test', apiHost: 'https://other.invalid' },
    { operationId: 'op-x', providerId: 'openai', modelId: 'gpt-test', mode: 'streaming' },
    { operationId: '', providerId: 'openai', modelId: 'gpt-test' },
  ]) {
    await expect(invoke(TEST_MODEL_CONNECTION, request)).resolves.toEqual({ ok: false, error: 'invalid-request' })
  }
  await expect(
    invoke(TEST_MODEL_CONNECTION, { operationId: 'op-x', providerId: 'openai', modelId: 'gpt-test' }, 'extra')
  ).resolves.toEqual({ ok: false, error: 'invalid-request' })
  expect(read).not.toHaveBeenCalled()
  for (const badEvent of [
    { sender: {}, senderFrame: {} },
    { sender: { mainFrame: {} }, senderFrame: {} },
  ]) {
    await expect(
      handlerFor(TEST_MODEL_CONNECTION)(badEvent, { operationId: 'op-x', providerId: 'openai', modelId: 'gpt-test' })
    ).resolves.toEqual({ ok: false, error: 'unauthorized' })
  }
  await expect(
    invoke(TEST_MODEL_CONNECTION, { operationId: 'op-x', providerId: 'unknown-provider', modelId: 'gpt-test' })
  ).resolves.toEqual({ ok: false, error: 'unknown-provider' })
  expect(createDependencies).not.toHaveBeenCalled()
})
