// Slice 7h pass 4: auto-review trigger routes through the main-host service client when the flag is on.
import type { Message } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  judgeStart: vi.fn(),
  review: vi.fn(),
  setSessionSettings: vi.fn(),
  client: undefined as undefined | { judgeStart: (...args: unknown[]) => Promise<unknown> },
}))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: {
      getSessionHeader: vi.fn(async () => ({ header: { type: 'chat' }, revision: 1 })),
      readSessionTranscriptWindow: vi.fn(async () => ({
        messages: [
          { message: { id: 'u1', role: 'user', timestamp: 1, contentParts: [{ type: 'text', text: 'Do the work' }] } },
          { message: { id: 'a1', role: 'assistant', timestamp: 2, contentParts: [{ type: 'text', text: 'Work done.' }] } },
        ],
      })),
      updateMessage: vi.fn(),
    },
  },
}))
vi.mock('@/stores/session/session-settings', () => ({
  getSessionSettings: vi.fn(async () => ({ executorJudge: { enabled: true, mode: 'supervised' } })),
}))
vi.mock('@/stores/sessionActivityStore', () => ({ isSessionGenerating: vi.fn(() => false) }))
vi.mock('../queue-projection', () => ({ readQueuedWork: vi.fn(async () => false) }))
vi.mock('@/packages/basic-chat-run-client', () => ({
  mainBasicChatClient: () => mocks.client,
}))
vi.mock('./judge-session', () => ({
  getJudgeSessionController: () => ({
    isRunning: false,
    setSessionSettings: mocks.setSessionSettings,
    review: mocks.review,
  }),
}))
vi.mock('./judge-parts', () => ({ upsertExecutorJudgePart: vi.fn(async () => {}) }))

import {
  _resetAutoReviewStateForTests,
  maybeAutoReviewAfterGeneration,
} from './auto-review'

describe('auto-review trigger routing (7h pass 4)', () => {
  beforeEach(() => {
    _resetAutoReviewStateForTests()
    mocks.judgeStart.mockReset()
    mocks.review.mockReset()
    mocks.client = undefined
  })

  it('uses the service client when the flag is on and never the renderer controller', async () => {
    mocks.client = { judgeStart: mocks.judgeStart as (...args: unknown[]) => Promise<unknown> }
    mocks.judgeStart.mockResolvedValue({ status: 'started', review: { mode: 'supervised' } })
    const result = await maybeAutoReviewAfterGeneration('s1')
    expect(result).toMatchObject({ triggered: true, messageId: 'a1' })
    expect(mocks.judgeStart).toHaveBeenCalledWith({ sessionId: 's1', replyMessageId: 'a1', mode: 'supervised' })
    expect(mocks.review).not.toHaveBeenCalled()
  })

  it('reports busy when the service refuses the start', async () => {
    mocks.client = { judgeStart: mocks.judgeStart as (...args: unknown[]) => Promise<unknown> }
    mocks.judgeStart.mockResolvedValue({ status: 'conflict', reason: 'already running' })
    const result = await maybeAutoReviewAfterGeneration('s2')
    expect(result).toEqual({ triggered: false, reason: 'busy' })
    expect(mocks.review).not.toHaveBeenCalled()
  })

  it('keeps the renderer controller path when the flag is off', async () => {
    mocks.review.mockResolvedValue(null)
    const result = await maybeAutoReviewAfterGeneration('s3')
    expect(result).toMatchObject({ triggered: true, messageId: 'a1' })
    expect(mocks.review).toHaveBeenCalled()
    expect(mocks.judgeStart).not.toHaveBeenCalled()
  })
})

export type _Keep = Message
