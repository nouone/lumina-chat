import { LIST_PROVIDER_MODELS } from '@shared/provider-discovery'
import type { ElectronIPC } from '@shared/electron-types'
import { ModelProviderType, type Settings } from '@shared/types'
import { beforeEach, expect, it, vi } from 'vitest'
import DesktopPlatform from '@/platform/desktop_platform'
import { getModelSettingUtil } from './index'
import { updateAllLocalModels } from './util'

const mocks = vi.hoisted(() => ({
  platform: { listProviderModels: vi.fn() },
  invoke: vi.fn(),
  manifest: vi.fn(),
  registryModels: vi.fn(),
  enrich: vi.fn((models) => models),
  discovered: vi.fn(),
  getSettings: vi.fn(),
  setState: vi.fn(),
  flushPersistence: vi.fn(),
  createModelDependencies: vi.fn(),
}))
vi.mock('@/platform', () => ({ default: mocks.platform }))
vi.mock('@/adapters', () => ({ createModelDependencies: mocks.createModelDependencies }))
vi.mock('@/stores/settingsStore', () => ({
  settingsService: { flushPersistence: mocks.flushPersistence },
  settingsStore: { getState: mocks.getSettings, setState: mocks.setState },
}))
vi.mock('../model-registry', () => ({
  getRegistry: vi.fn(),
  getProviderModelsFromRegistry: mocks.registryModels,
  enrichModelsFromRegistry: mocks.enrich,
  getDiscoveredModels: mocks.discovered,
}))
vi.mock('../remote', () => ({ getModelManifest: mocks.manifest }))

beforeEach(() => {
  vi.clearAllMocks()
  const desktop = new DesktopPlatform({ invoke: mocks.invoke } as unknown as ElectronIPC)
  mocks.platform.listProviderModels.mockImplementation(desktop.listProviderModels.bind(desktop))
  mocks.invoke.mockResolvedValue({ ok: true, models: [{ modelId: 'provider-model' }] })
  mocks.manifest.mockResolvedValue({ models: [{ modelId: 'manifest-model' }] })
  mocks.registryModels.mockReturnValue([{ modelId: 'gpt-5.4' }, { modelId: 'uncurated' }])
  mocks.discovered.mockReturnValue([])
})

it.each([
  ['openai', undefined],
  ['custom-id', ModelProviderType.OpenAIResponses],
] as const)('uses the settings-page merge seam for %s with only a provider ID on IPC', async (id, type) => {
  mocks.invoke.mockResolvedValue({
    ok: true,
    models: [{ modelId: 'local-model', nickname: 'Remote' }, { modelId: 'provider-model' }],
  })
  const config = getModelSettingUtil(id, type)
  const local = { modelId: 'local-model', nickname: 'Local' }
  await expect(
    config.getMergeOptionGroups({ models: [local], apiHost: 'https://renderer-draft.invalid' })
  ).resolves.toEqual([local, { modelId: 'manifest-model' }, { modelId: 'provider-model' }])
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith(LIST_PROVIDER_MODELS, id)
  expect(mocks.createModelDependencies).not.toHaveBeenCalled()
  expect(mocks.enrich).toHaveBeenCalledOnce()
})

it('uses the same curated registry fallback when desktop discovery fails', async () => {
  mocks.invoke.mockResolvedValue({ ok: false, error: 'discovery-failed' })
  const config = getModelSettingUtil('openai')
  await expect(config.getMergeOptionGroups({})).resolves.toEqual([
    { modelId: 'manifest-model' },
    { modelId: 'gpt-5.4' },
  ])
  expect(mocks.discovered).not.toHaveBeenCalled()
})

it('refreshes builtin and custom local metadata through desktop IPC and keeps local edits', async () => {
  const result = { modelId: 'provider-model', nickname: 'Local', contextWindow: 4096 }
  let settings: Partial<Settings> = {
    providers: {
      openai: { models: [{ modelId: 'provider-model', nickname: 'Local' }] },
      'custom-id': { models: [{ modelId: 'provider-model', nickname: 'Local' }] },
    },
    customProviders: [{ id: 'custom-id', type: ModelProviderType.Claude, name: 'Custom', isCustom: true }],
  }
  mocks.getSettings.mockImplementation(() => ({ ...settings, getSettings: () => settings }))
  mocks.setState.mockImplementation((update) => {
    settings = update(settings)
  })
  mocks.invoke.mockResolvedValue({
    ok: true,
    models: [{ modelId: 'provider-model', nickname: 'Remote', contextWindow: 4096 }],
  })

  await updateAllLocalModels()

  expect(mocks.invoke.mock.calls).toHaveLength(2)
  expect(mocks.invoke.mock.calls).toEqual(
    expect.arrayContaining([
      [LIST_PROVIDER_MODELS, 'openai'],
      [LIST_PROVIDER_MODELS, 'custom-id'],
    ])
  )
  expect(settings.providers?.openai?.models).toEqual([result])
  expect(settings.providers?.['custom-id']?.models).toEqual([result])
  expect(mocks.createModelDependencies).not.toHaveBeenCalled()
})
