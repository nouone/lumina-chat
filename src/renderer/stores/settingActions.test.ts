import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  platform: {} as Record<string, unknown>,
  getState: vi.fn(),
}))
vi.mock('@/platform', () => ({ default: mocks.platform }))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: mocks.getState },
  useSettingsStore: () => undefined,
}))
vi.mock('./atoms', () => ({ remoteConfigAtom: {} }))

import { needEditSetting } from './settingActions'

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.platform)) delete mocks.platform[key]
})

it('uses the main operation credential status for desktop eligibility', async () => {
  mocks.platform.getProviderCredentialStatus = vi
    .fn()
    .mockResolvedValue({ openai: { apiKey: true, aws: false, oauth: false } })
  mocks.getState.mockReturnValue({ licenseKey: undefined, providers: { openai: {} } })
  await expect(needEditSetting()).resolves.toBe(false)
})

it('counts OAuth credentials and the Bedrock AWS tuple from status', async () => {
  mocks.platform.getProviderCredentialStatus = vi.fn().mockResolvedValue({
    claude: { apiKey: false, aws: false, oauth: true },
    bedrock: { apiKey: false, aws: true, oauth: false },
  })
  mocks.getState.mockReturnValue({ licenseKey: undefined, providers: { claude: {}, bedrock: {} } })
  await expect(needEditSetting()).resolves.toBe(false)
})

it('still needs setup without credentials or models', async () => {
  mocks.platform.getProviderCredentialStatus = vi.fn().mockResolvedValue({})
  mocks.getState.mockReturnValue({ licenseKey: undefined, providers: { openai: {} } })
  await expect(needEditSetting()).resolves.toBe(true)
})

it('counts configured models for keyless providers', async () => {
  mocks.platform.getProviderCredentialStatus = vi.fn().mockResolvedValue({})
  mocks.getState.mockReturnValue({
    licenseKey: undefined,
    providers: { ollama: { models: [{ modelId: 'llama' }] } },
  })
  await expect(needEditSetting()).resolves.toBe(false)
})

it('short-circuits on a license key without reading credential status', async () => {
  const status = vi.fn()
  mocks.platform.getProviderCredentialStatus = status
  mocks.getState.mockReturnValue({ licenseKey: 'license', providers: {} })
  await expect(needEditSetting()).resolves.toBe(false)
  expect(status).not.toHaveBeenCalled()
})

it('derives status from raw settings on hosts without the main operation', async () => {
  mocks.getState.mockReturnValue({
    licenseKey: undefined,
    providers: {
      openai: { apiKey: 'sk-test' },
      bedrock: { accessKey: 'ak', secretKey: 'sk' },
    },
  })
  await expect(needEditSetting()).resolves.toBe(false)
})
