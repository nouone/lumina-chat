import type { ElectronIPC } from '@shared/electron-types'
import { CANCEL_MODEL_CONNECTION, TEST_MODEL_CONNECTION } from '@shared/provider-connection'
import { beforeEach, expect, it, vi } from 'vitest'
import DesktopPlatform from './desktop_platform'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), onModelConnectionProgress: vi.fn() }))

const ipc = () =>
  ({ invoke: mocks.invoke, onModelConnectionProgress: mocks.onModelConnectionProgress }) as unknown as ElectronIPC

beforeEach(() => {
  vi.clearAllMocks()
  mocks.invoke.mockResolvedValue({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  mocks.onModelConnectionProgress.mockReturnValue(() => {})
})

it('bridges the connection request with an operation id and forwards only its progress', async () => {
  const platform = new DesktopPlatform(ipc())
  const bridge = platform.testModelConnection?.bind(platform)
  if (!bridge) throw new Error('desktop connection bridge is missing')
  const unsubscribe = vi.fn()
  mocks.onModelConnectionProgress.mockReturnValue(unsubscribe)
  const onStateChange = vi.fn()
  const pending = bridge({ providerId: 'openai', modelId: 'gpt-test', mode: 'capabilities' }, { onStateChange })
  expect(mocks.invoke).toHaveBeenCalledWith(
    TEST_MODEL_CONNECTION,
    expect.objectContaining({ providerId: 'openai', modelId: 'gpt-test', mode: 'capabilities' })
  )
  const [, request] = mocks.invoke.mock.calls[0]
  expect(typeof request.operationId).toBe('string')
  expect(request.operationId.length).toBeGreaterThan(0)

  const progressCallback = mocks.onModelConnectionProgress.mock.calls[0][0]
  progressCallback({ operationId: request.operationId, state: { testing: true, basicTest: { status: 'success' } } })
  expect(onStateChange).toHaveBeenCalledWith({ testing: true, basicTest: { status: 'success' } })
  progressCallback({ operationId: 'other-operation', state: { testing: false } })
  expect(onStateChange).toHaveBeenCalledOnce()

  await expect(pending).resolves.toEqual({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('cancels the operation through the cancel channel when the caller signal aborts', async () => {
  const platform = new DesktopPlatform(ipc())
  const bridge = platform.testModelConnection?.bind(platform)
  if (!bridge) throw new Error('desktop connection bridge is missing')
  const unsubscribe = vi.fn()
  mocks.onModelConnectionProgress.mockReturnValue(unsubscribe)
  let resolveInvoke: ((value: unknown) => void) | undefined
  mocks.invoke.mockImplementation((channel: string) => {
    if (channel === TEST_MODEL_CONNECTION)
      return new Promise((resolve) => {
        resolveInvoke = resolve
      })
    return Promise.resolve({ ok: true })
  })
  const controller = new AbortController()
  const pending = bridge({ providerId: 'openai', modelId: 'gpt-test', mode: 'ping' }, { signal: controller.signal })
  controller.abort()
  const testCall = mocks.invoke.mock.calls.find((call) => call[0] === TEST_MODEL_CONNECTION)
  if (!testCall) throw new Error('connection request was not sent')
  const [, request] = testCall
  expect(mocks.invoke).toHaveBeenLastCalledWith(CANCEL_MODEL_CONNECTION, request.operationId)
  resolveInvoke?.({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  await expect(pending).resolves.toEqual({ ok: true, state: { testing: false, basicTest: { status: 'success' } } })
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('reads credential status from the committed settings snapshot', async () => {
  const platform = new DesktopPlatform(ipc())
  const statusReader = platform.getProviderCredentialStatus?.bind(platform)
  if (!statusReader) throw new Error('credential status reader is missing')
  mocks.invoke.mockResolvedValue({
    epoch: 'epoch',
    revision: 1,
    status: 'ready',
    settings: {},
    credentials: { openai: { apiKey: true, aws: false, oauth: false } },
  })
  await expect(statusReader()).resolves.toEqual({
    openai: { apiKey: true, aws: false, oauth: false },
  })
})
