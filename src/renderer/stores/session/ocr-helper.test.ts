import type { ModelInterface } from '@shared/models/types'
import type { Message, Settings } from '@shared/types'
import { ModelProviderEnum } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getImageMock, getModelMock, getModelSettingsMock, mainHostAuxiliaryEnabledMock, createHostAwareModelMock } =
  vi.hoisted(() => ({
    getImageMock: vi.fn(),
    getModelMock: vi.fn(),
    getModelSettingsMock: vi.fn(),
    mainHostAuxiliaryEnabledMock: vi.fn(),
    createHostAwareModelMock: vi.fn(),
  }))

vi.mock('@shared/models', () => ({
  getModel: getModelMock,
}))

vi.mock('@shared/utils/model_settings', () => ({
  getModelSettings: getModelSettingsMock,
}))

vi.mock('@/packages/host-auxiliary-generation', () => ({
  mainHostAuxiliaryEnabled: mainHostAuxiliaryEnabledMock,
  createHostAwareModel: createHostAwareModelMock,
}))

vi.mock('@/adapters', () => ({
  createModelDependencies: vi.fn(async () => ({ storage: { getImage: getImageMock } })),
}))

import { getOCRModel, ocrImagesInMessages } from './ocr-helper'

describe('getOCRModel', () => {
  const configs = { uuid: 'config-1' }
  const dependencies = { storage: {} } as never

  beforeEach(() => {
    vi.clearAllMocks()
    mainHostAuxiliaryEnabledMock.mockReturnValue(false)
    getModelSettingsMock.mockImplementation((_settings, provider, model) => ({ provider, modelId: model }))
    getModelMock.mockReturnValue({ modelId: 'renderer-ocr-model' } as unknown as ModelInterface)
    createHostAwareModelMock.mockResolvedValue({ modelId: 'main-ocr-model' } as unknown as ModelInterface)
  })

  it('returns null when no OCR model is configured and no license key exists', async () => {
    const result = await getOCRModel({} as Settings, configs, dependencies)

    expect(result).toBeNull()
    expect(getModelMock).not.toHaveBeenCalled()
    expect(createHostAwareModelMock).not.toHaveBeenCalled()
  })

  it('falls back to the Chatbox AI OCR model on the renderer path when the scheduling gate is off', async () => {
    const settings = { licenseKey: 'license-key' } as Settings

    const result = await getOCRModel(settings, configs, dependencies)

    expect(getModelSettingsMock).toHaveBeenCalledWith(settings, ModelProviderEnum.ChatboxAI, 'chatbox-ocr-1')
    expect(getModelMock).toHaveBeenCalledWith(
      { provider: ModelProviderEnum.ChatboxAI, modelId: 'chatbox-ocr-1' },
      settings,
      configs,
      dependencies
    )
    expect(result).toMatchObject({ providerName: 'Chatbox AI' })
    expect(result?.model).toBe(getModelMock.mock.results[0].value)
    expect(createHostAwareModelMock).not.toHaveBeenCalled()
  })

  it('respects the user-configured OCR model when the scheduling gate is off', async () => {
    const settings = {
      ocrModel: { provider: 'openai', model: 'gpt-4o-mini' },
      licenseKey: 'license-key',
    } as unknown as Settings

    const result = await getOCRModel(settings, configs, dependencies)

    expect(getModelSettingsMock).toHaveBeenCalledWith(settings, 'openai', 'gpt-4o-mini')
    expect(getModelMock).toHaveBeenCalledWith(
      { provider: 'openai', modelId: 'gpt-4o-mini' },
      settings,
      configs,
      dependencies
    )
    expect(result).toMatchObject({ providerName: 'openai' })
    expect(createHostAwareModelMock).not.toHaveBeenCalled()
  })

  it('routes OCR model construction through the main host when the scheduling gate is on', async () => {
    mainHostAuxiliaryEnabledMock.mockReturnValue(true)

    const result = await getOCRModel(
      { ocrModel: { provider: 'openai', model: 'gpt-4o-mini' } } as unknown as Settings,
      configs,
      dependencies
    )

    expect(createHostAwareModelMock).toHaveBeenCalledWith(
      { provider: 'openai', modelId: 'gpt-4o-mini' },
      { purpose: 'ocr' }
    )
    expect(getModelMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ providerName: 'openai' })
    expect(result?.model).toBe(await createHostAwareModelMock.mock.results[0].value)
  })

  it('routes the license fallback through the main host when the scheduling gate is on', async () => {
    mainHostAuxiliaryEnabledMock.mockReturnValue(true)

    const result = await getOCRModel({ licenseKey: 'license-key' } as Settings, configs, dependencies)

    expect(createHostAwareModelMock).toHaveBeenCalledWith(
      { provider: ModelProviderEnum.ChatboxAI, modelId: 'chatbox-ocr-1' },
      { purpose: 'ocr' }
    )
    expect(getModelMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ providerName: 'Chatbox AI' })
  })
})

describe('ocrImagesInMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getImageMock.mockResolvedValue('data:image/png;base64,aW1hZ2U=')
  })

  it('passes the owning session id to each OCR request', async () => {
    const chatMock = vi.fn().mockResolvedValue({ contentParts: [{ type: 'text', text: 'OCR result' }] })
    const model = { chat: chatMock } as unknown as ModelInterface
    const messages: Message[] = [
      { id: 'user-1', role: 'user', contentParts: [{ type: 'image', storageKey: 'image-1' }] },
    ]

    await ocrImagesInMessages(messages, model, 'session-1')

    expect(chatMock).toHaveBeenCalledWith(expect.any(Array), { sessionId: 'session-1' })
    expect(messages[0].contentParts[0]).toMatchObject({ type: 'image', ocrResult: 'OCR result' })
  })
})
