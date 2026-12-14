import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { createModelMock } = vi.hoisted(() => ({ createModelMock: vi.fn() }))
vi.mock('@/adapters', () => ({ createModel: createModelMock }))

import { createHostAwareModel, MainHostAuxiliaryModel, mainHostAuxiliaryEnabled } from './host-auxiliary-generation'

interface StubDesktopWindow {
  electronAPI?: {
    mainInferenceScheduling?: boolean
    invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>
  }
}

function stubDesktopWindow(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>, enabled = true) {
  vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: enabled, invoke } } as StubDesktopWindow)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('host-aware auxiliary generation', () => {
  it('falls back to the renderer model factory when main-host mediation is off', async () => {
    expect(mainHostAuxiliaryEnabled()).toBe(false)
    const rendererModel = { id: 'renderer-model' }
    createModelMock.mockResolvedValue(rendererModel)
    const model = await createHostAwareModel({} as never, { purpose: 'autoTitle' })
    expect(model).toBe(rendererModel)
    expect(createModelMock).toHaveBeenCalledOnce()
  })

  it('routes the auxiliary chat through the named main operation with portable payloads', async () => {
    const invoke = vi.fn(async () => ({
      id: 'op-1',
      text: 'Draft title',
      toolCalls: [{ toolName: 'submit_command_assessment', args: { decision: 'approve', riskFlags: [] } }],
    }))
    stubDesktopWindow(invoke)
    expect(mainHostAuxiliaryEnabled()).toBe(true)
    const onResultChange = vi.fn()
    const model = await createHostAwareModel({} as never, {
      purpose: 'commandAssessment',
      tools: [{ name: 'submit_command_assessment', inputSchema: { type: 'object' } }],
      maxSteps: 1,
    })
    expect(model).toBeInstanceOf(MainHostAuxiliaryModel)
    const result = await model.chat(
      [
        { role: 'system', content: [{ type: 'text', text: 'Policy' }] },
        { role: 'user', content: 'ls' },
      ] as never,
      { sessionId: 'session-1', onResultChange }
    )
    expect(invoke).toHaveBeenCalledWith(BASIC_CHAT_RUNS.auxiliary, {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      purpose: 'commandAssessment',
      sessionId: 'session-1',
      messages: [
        { role: 'system', content: 'Policy' },
        { role: 'user', content: 'ls' },
      ],
      tools: [{ name: 'submit_command_assessment', inputSchema: { type: 'object' } }],
      maxSteps: 1,
    })
    expect(result.contentParts).toEqual([
      { type: 'text', text: 'Draft title', stepIndex: 0 },
      {
        type: 'tool-call',
        state: 'call',
        toolCallId: 'auxiliary-op-1-0',
        toolName: 'submit_command_assessment',
        args: { decision: 'approve', riskFlags: [] },
        stepIndex: 0,
      },
    ])
    expect(onResultChange).toHaveBeenCalledWith({ contentParts: result.contentParts })
    expect(result.finishReason).toBe('stop')
  })

  it('streams the auxiliary result as text stream parts', async () => {
    const invoke = vi.fn(async () => ({ id: 'op-2', text: 'Streamed summary', toolCalls: [] }))
    stubDesktopWindow(invoke)
    const model = await createHostAwareModel({} as never, { purpose: 'summary' })
    const parts: { type: string; text?: string }[] = []
    for await (const part of model.chatStream([{ role: 'user', content: 'Summarize' }] as never, {
      sessionId: 'session-2',
    })) {
      parts.push(part as { type: string; text?: string })
    }
    expect(parts.map((part) => part.type)).toEqual(['text-start', 'text-delta', 'text-end'])
    expect(parts[1]).toMatchObject({ text: 'Streamed summary' })
  })

  it('cancels the main operation when the caller aborts', async () => {
    const invokes: { channel: string; payload: unknown }[] = []
    const resolvers: ((value: unknown) => void)[] = []
    const invoke = vi.fn((channel: string, payload: unknown) => {
      invokes.push({ channel, payload })
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    })
    stubDesktopWindow(invoke)
    const controller = new AbortController()
    const model = await createHostAwareModel({} as never, { purpose: 'autoTitle' })
    const pending = model.chat([{ role: 'user', content: 'Name this' }] as never, { signal: controller.signal })
    await vi.waitFor(() => expect(invokes).toHaveLength(1))
    controller.abort()
    await vi.waitFor(() => expect(invokes).toHaveLength(2))
    resolvers[0]({ id: 'op-3', text: '', toolCalls: [] })
    await expect(pending).resolves.toMatchObject({ finishReason: 'stop' })
    expect(invokes[1]).toMatchObject({ channel: BASIC_CHAT_RUNS.cancel })
    expect(invokes[1].payload).toBe((invokes[0].payload as { operationId: string }).operationId)
  })

  it('keeps model capabilities and paint behavior host-neutral', async () => {
    stubDesktopWindow(vi.fn())
    const model = await createHostAwareModel({} as never, { purpose: 'summary' })
    expect(model.isSupportVision()).toBe(false)
    expect(model.isSupportToolUse()).toBe(true)
    expect(model.isSupportSystemMessage()).toBe(true)
    expect(model.normalizeCompletedResponse([{ type: 'text', text: 'x', stepIndex: 0 }], 'stop')).toEqual([
      { type: 'text', text: 'x', stepIndex: 0 },
    ])
    await expect(model.paint({ prompt: 'x', num: 1 })).rejects.toThrow('do not paint')
  })
})
