import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  hasQueuedWork: vi.fn(),
  getQueuePausedReason: vi.fn(),
}))
vi.mock('@/stores/session/message-queue', () => ({
  hasQueuedWork: mocks.hasQueuedWork,
  getQueuePausedReason: mocks.getQueuePausedReason,
}))

import { readQueuePausedReason, readQueuePresence, readQueuedWork } from './queue-projection'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('falls back to the renderer queue when the main-host client is absent', async () => {
  mocks.hasQueuedWork.mockReturnValue(true)
  mocks.getQueuePausedReason.mockReturnValue('stopped')
  await expect(readQueuedWork('s1')).resolves.toBe(true)
  await expect(readQueuePausedReason('s1')).resolves.toBe('stopped')
  await expect(readQueuePresence('s1')).resolves.toEqual({ queued: true, pausedReason: 'stopped' })
})

it('reads presence and pause reason from the main host when the flag is on', async () => {
  const invoke = vi.fn(async (channel: string, payload: unknown) => {
    expect(channel).toBe(BASIC_CHAT_RUNS.readQueue)
    expect(payload).toBe('s1')
    return {
      entries: [{ kind: 'message', id: 'm1', createdAt: 1, text: 'queued', commandId: 'm1' }],
      pausedReason: 'error',
    }
  })
  vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
  await expect(readQueuedWork('s1')).resolves.toBe(true)
  await expect(readQueuePausedReason('s1')).resolves.toBe('error')
  expect(mocks.hasQueuedWork).not.toHaveBeenCalled()
  expect(mocks.getQueuePausedReason).not.toHaveBeenCalled()
})

it('reports no queued work for an empty projected queue', async () => {
  vi.stubGlobal('window', {
    electronAPI: {
      mainInferenceScheduling: true,
      invoke: vi.fn(async () => ({ entries: [] })),
    },
  })
  await expect(readQueuePresence('s1')).resolves.toEqual({ queued: false })
})
