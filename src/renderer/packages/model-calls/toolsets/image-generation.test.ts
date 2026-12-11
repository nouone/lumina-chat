import { describe, expect, it, vi } from 'vitest'

vi.mock('@/packages/chatbox-cli', () => ({
  executeChatboxCli: vi.fn(async () => ({ ok: true })),
  getChatboxCliDescription: () => 'product-info CLI description',
}))

import {
  buildImageGenerationToolSet,
  hasConfiguredImageModel,
  IMAGE_GENERATION_INSTRUCTIONS,
  IMAGE_GENERATION_TOOL_DESCRIPTION,
} from './image-generation'

describe('hasConfiguredImageModel', () => {
  it('is false without providers or image models', () => {
    expect(hasConfiguredImageModel({ providers: undefined })).toBe(false)
    expect(hasConfiguredImageModel({ providers: { lamina: { models: [{ modelId: 'qwen4', type: 'chat' }] } } })).toBe(
      false
    )
  })

  it('is true when a provider lists an enabled image model', () => {
    expect(
      hasConfiguredImageModel({ providers: { 'sd-server': { models: [{ modelId: 'sd-cpp-local', type: 'image' }] } } })
    ).toBe(true)
  })

  it('ignores excluded image models', () => {
    expect(
      hasConfiguredImageModel({
        providers: {
          'sd-server': { models: [{ modelId: 'sd-cpp-local', type: 'image' }], excludedModels: ['sd-cpp-local'] },
        },
      })
    ).toBe(false)
  })
})

describe('buildImageGenerationToolSet', () => {
  it('exposes chatbox_cli with the image description and instructions', () => {
    const { tools, description } = buildImageGenerationToolSet({ sessionId: 's1' })
    expect(Object.keys(tools)).toEqual(['chatbox_cli'])
    expect(tools.chatbox_cli.description).toBe(IMAGE_GENERATION_TOOL_DESCRIPTION)
    expect(description).toBe(IMAGE_GENERATION_INSTRUCTIONS)
    expect(description).not.toContain('product-info')
  })

  it('runs image commands through the Chatbox CLI executor', async () => {
    const { executeChatboxCli } = await import('@/packages/chatbox-cli')
    const { tools } = buildImageGenerationToolSet({ sessionId: 's1' })
    const argv = ['image', 'generate', '--prompt', 'a foggy harbor at dawn']
    await tools.chatbox_cli.execute?.({ argv }, { toolCallId: 'call-1', messages: [] } as never)
    expect(executeChatboxCli).toHaveBeenCalledWith(
      { argv },
      expect.objectContaining({ toolCallId: 'call-1' }),
      { sessionId: 's1' }
    )
  })
})
