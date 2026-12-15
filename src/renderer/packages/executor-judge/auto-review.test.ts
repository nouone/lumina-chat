import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import type { Message, SessionHeader } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: {
      getSessionHeader: vi.fn(),
      readSessionTranscriptWindow: vi.fn(),
      updateMessage: vi.fn(),
    },
  },
}))
vi.mock('@/stores/session/message-queue', () => ({
  hasQueuedWork: vi.fn(() => false),
  getQueuePausedReason: vi.fn(() => undefined),
}))
vi.mock('@/stores/session/session-settings', () => ({
  getSessionSettings: vi.fn(),
}))
vi.mock('@/stores/sessionActivityStore', () => ({
  isSessionGenerating: vi.fn(() => false),
}))
vi.mock('./judge-session', () => ({
  getJudgeSessionController: vi.fn(),
}))
vi.mock('./judge-parts', () => ({
  upsertExecutorJudgePart: vi.fn(async () => {}),
}))

import { rendererApplication } from '@/app/renderer-application'
import { hasQueuedWork } from '@/stores/session/message-queue'
import { getSessionSettings } from '@/stores/session/session-settings'
import { isSessionGenerating } from '@/stores/sessionActivityStore'
import {
  _resetAutoReviewStateForTests,
  decideAutoReview,
  maybeAutoReviewAfterGeneration,
  selectReviewTarget,
  type AutoReviewInput,
} from './auto-review'
import { getJudgeSessionController } from './judge-session'

function message(partial: Partial<Message> & Pick<Message, 'id' | 'role'>): Message {
  return {
    timestamp: 1,
    contentParts: partial.role === 'user' ? [{ type: 'text', text: 'task' }] : [{ type: 'text', text: 'reply' }],
    ...partial,
  } as Message
}

const baseInput: AutoReviewInput = {
  sessionType: 'chat',
  reply: message({ id: 'a1', role: 'assistant' }),
  judge: { enabled: true, mode: 'supervised' },
  controllerRunning: false,
  generating: false,
  queued: false,
  alreadyReviewed: false,
}

describe('decideAutoReview', () => {
  it('triggers for enabled supervised and autonomous sessions', () => {
    expect(decideAutoReview(baseInput)).toEqual({ triggered: true })
    expect(decideAutoReview({ ...baseInput, judge: { enabled: true, mode: 'autonomous' } })).toEqual({ triggered: true })
    // An unset mode defaults to supervised and still auto-triggers.
    expect(decideAutoReview({ ...baseInput, judge: { enabled: true } })).toEqual({ triggered: true })
  })

  it('skips a greeting or thanks without skipping terse task answers', () => {
    const prompt = message({ id: 'u', role: 'user', contentParts: [{ type: 'text', text: 'Thanks!' }] })
    const reply = message({ id: 'a', role: 'assistant', contentParts: [{ type: 'text', text: 'You’re welcome.' }] })
    expect(decideAutoReview({ ...baseInput, prompt, reply }).reason).toBe('trivial-reply')
    expect(decideAutoReview({ ...baseInput, prompt: { ...prompt, contentParts: [{ type: 'text', text: 'Was the upload successful?' }] }, reply }).triggered).toBe(true)
    expect(decideAutoReview({ ...baseInput, prompt, reply: { ...reply, contentParts: [{ type: 'text', text: 'Done.' }] } }).triggered).toBe(true)
    expect(decideAutoReview({ ...baseInput, prompt, reply: { ...reply, contentParts: [
      ...reply.contentParts, { type: 'tool-call', toolCallId: 'read', toolName: 'read_file', state: 'result', args: {}, result: {} },
    ] } }).triggered).toBe(true)
  })

  it('never auto-triggers manual mode', () => {
    expect(decideAutoReview({ ...baseInput, judge: { enabled: true, mode: 'manual' } })).toEqual({
      triggered: false,
      reason: 'manual-mode',
    })
  })

  it('skips disabled Judge (the default for new chats)', () => {
    expect(decideAutoReview({ ...baseInput, judge: undefined })).toEqual({ triggered: false, reason: 'disabled' })
    expect(decideAutoReview({ ...baseInput, judge: { enabled: false } })).toEqual({
      triggered: false,
      reason: 'disabled',
    })
  })

  it('skips duplicates, busy controllers and interfering generations', () => {
    expect(decideAutoReview({ ...baseInput, alreadyReviewed: true }).reason).toBe('duplicate')
    expect(decideAutoReview({ ...baseInput, controllerRunning: true }).reason).toBe('busy')
    expect(decideAutoReview({ ...baseInput, generating: true }).reason).toBe('queued')
    expect(decideAutoReview({ ...baseInput, queued: true }).reason).toBe('queued')
  })

  it('skips picture sessions and missing replies', () => {
    expect(decideAutoReview({ ...baseInput, sessionType: 'picture' }).reason).toBe('not-chat')
    expect(decideAutoReview({ ...baseInput, reply: null }).reason).toBe('no-reply')
  })
})

describe('selectReviewTarget', () => {
  it('picks the latest settled reply with its preceding user task', () => {
    const rows = [
      message({ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'first task' }] }),
      message({ id: 'a1', role: 'assistant', contentParts: [{ type: 'text', text: 'first reply' }] }),
      message({ id: 'u2', role: 'user', contentParts: [{ type: 'text', text: 'second task' }] }),
      message({ id: 'a2', role: 'assistant', contentParts: [{ type: 'text', text: 'second reply' }] }),
    ]
    expect(selectReviewTarget(rows)?.reply.id).toBe('a2')
    expect(selectReviewTarget(rows)?.taskText).toBe('second task')
  })

  it('skips streaming, errored, empty and fork-marker replies', () => {
    const rows = [
      message({ id: 'u1', role: 'user' }),
      message({ id: 'a1', role: 'assistant', generating: true }),
      message({ id: 'a2', role: 'assistant', error: 'boom' }),
      message({ id: 'a3', role: 'assistant', contentParts: [{ type: 'text', text: '   ' }] }),
      message({ id: 'a4', role: 'assistant', isForkMarker: true }),
    ]
    expect(selectReviewTarget(rows)).toBeNull()
    const good = [
      ...rows,
      message({ id: 'a5', role: 'assistant', contentParts: [{ type: 'text', text: 'ok' }] }),
    ]
    expect(selectReviewTarget(good)?.reply.id).toBe('a5')
  })
})

describe('maybeAutoReviewAfterGeneration', () => {
  beforeEach(() => {
    _resetAutoReviewStateForTests()
    vi.mocked(rendererApplication.sessions.getSessionHeader).mockReset()
    vi.mocked(rendererApplication.sessions.readSessionTranscriptWindow).mockReset()
    vi.mocked(getSessionSettings).mockReset()
    vi.mocked(hasQueuedWork).mockReset().mockImplementation(() => false)
    vi.mocked(isSessionGenerating).mockReset().mockImplementation(() => false)
    vi.mocked(getJudgeSessionController).mockReset()
  })

  it('skips automatic review for a trivial greeting in the real completion entry point', async () => {
    const { review } = wireSession({ promptText: 'Hello!', replyText: 'Hello! How can I help?' })
    await expect(maybeAutoReviewAfterGeneration('s1')).resolves.toEqual({ triggered: false, reason: 'trivial-reply' })
    expect(review).not.toHaveBeenCalled()
  })

  function wireSession(options: {
    judge?: { enabled?: boolean; mode?: 'manual' | 'supervised' | 'autonomous' }
    running?: boolean
    promptText?: string
    replyText?: string
  } = {}) {
    vi.mocked(rendererApplication.sessions.getSessionHeader).mockResolvedValue({
      header: { id: 's1', revision: 3, type: 'chat', name: 'chat' } as SessionHeader,
      revision: 3,
    } as never)
    vi.mocked(rendererApplication.sessions.readSessionTranscriptWindow).mockResolvedValue({
      messages: [
        { message: message({ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: options.promptText ?? 'do the thing' }] }) },
        { message: message({ id: 'a1', role: 'assistant', contentParts: [{ type: 'text', text: options.replyText ?? 'the reply' }] }) },
      ],
      older: null,
    } as never)
    vi.mocked(getSessionSettings).mockResolvedValue({
      provider: 'p',
      modelId: 'm',
      executorJudge: { enabled: options.judge?.enabled ?? true, mode: options.judge?.mode ?? 'supervised' },
    } as never)
    const review = vi.fn(
      async (_request: {
        taskText: string
        executorText: string
        allowWorkspaceTools: boolean
        mode: string
        onPartUpdate: (update: unknown) => void | Promise<void>
      }) => ({
        status: 'pass' as const,
        cycles: [] as unknown[],
      })
    )
    const controller = {
      isRunning: options.running ?? false,
      isPaused: false,
      setSessionSettings: vi.fn(),
      review,
      correct: vi.fn(),
    }
    vi.mocked(getJudgeSessionController).mockReturnValue(controller as never)
    return { review, controller }
  }

  it('starts a supervised review after a completed generation', async () => {
    const { review } = wireSession()
    const result = await maybeAutoReviewAfterGeneration('s1')
    expect(result).toMatchObject({ triggered: true, messageId: 'a1', mode: 'supervised' })
    expect(review).toHaveBeenCalledOnce()
    const request = review.mock.calls[0]?.[0]
    expect(request?.taskText).toBe('do the thing')
    expect(request?.executorText).toBe('the reply')
    expect(request?.allowWorkspaceTools).toBe(false)
    expect(request?.mode).toBe('supervised')
  })

  it('passes autonomous mode through and never auto-runs manual', async () => {
    const { review } = wireSession({ judge: { mode: 'autonomous' } })
    expect(await maybeAutoReviewAfterGeneration('s1')).toMatchObject({ mode: 'autonomous' })
    expect(review.mock.calls[0]?.[0].mode).toBe('autonomous')

    _resetAutoReviewStateForTests()
    const manual = wireSession({ judge: { mode: 'manual' } })
    expect(await maybeAutoReviewAfterGeneration('s1')).toEqual({ triggered: false, reason: 'manual-mode' })
    expect(manual.review).not.toHaveBeenCalled()
  })

  it('does not review the same reply twice (no duplicate reviews)', async () => {
    wireSession()
    expect((await maybeAutoReviewAfterGeneration('s1')).triggered).toBe(true)
    expect((await maybeAutoReviewAfterGeneration('s1')).reason).toBe('duplicate')
  })

  it('skips while a review is already running or a generation is queued', async () => {
    const running = wireSession({ running: true })
    expect(await maybeAutoReviewAfterGeneration('s1')).toEqual({ triggered: false, reason: 'busy' })
    expect(running.review).not.toHaveBeenCalled()

    _resetAutoReviewStateForTests()
    wireSession()
    vi.mocked(hasQueuedWork).mockReturnValue(true)
    expect(await maybeAutoReviewAfterGeneration('s1')).toEqual({ triggered: false, reason: 'queued' })
  })

  it('reads the queued gate from the main host when its client is present', async () => {
    wireSession()
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe(BASIC_CHAT_RUNS.readQueue)
      return { entries: [{ kind: 'message', id: 'm1', createdAt: 1, text: 'queued', commandId: 'm1' }] }
    })
    vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
    try {
      expect(await maybeAutoReviewAfterGeneration('s1')).toEqual({ triggered: false, reason: 'queued' })
      expect(invoke).toHaveBeenCalledWith(BASIC_CHAT_RUNS.readQueue, 's1')
      expect(hasQueuedWork).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports onPartUpdate through the shared part upsert', async () => {
    const { upsertExecutorJudgePart } = await import('./judge-parts')
    wireSession()
    await maybeAutoReviewAfterGeneration('s1')
    const request = vi.mocked(getJudgeSessionController).mock.results[0].value.review.mock.calls[0]?.[0]
    await request?.onPartUpdate({
      runId: 'ej-x',
      mode: 'supervised',
      status: 'running',
      cycle: 1,
      maxCycles: 3,
    })
    expect(upsertExecutorJudgePart).toHaveBeenCalledWith('s1', 'a1', expect.objectContaining({ runId: 'ej-x' }))
  })
})