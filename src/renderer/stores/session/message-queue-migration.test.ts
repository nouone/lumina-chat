import type { Message } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getSessionMock, submitMock, insertMessageMock, generateMock, runCompactionMock, isCompactionInProgressMock, log } =
  vi.hoisted(() => {
    const backing = new Map<string, string>()
    globalThis.localStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => void backing.set(key, value),
      removeItem: (key: string) => void backing.delete(key),
      clear: () => backing.clear(),
      key: () => null,
      get length() {
        return backing.size
      },
    } as Storage
    return {
      getSessionMock: vi.fn(),
      submitMock: vi.fn(),
      insertMessageMock: vi.fn(),
      generateMock: vi.fn(),
      runCompactionMock: vi.fn(),
      isCompactionInProgressMock: vi.fn(),
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), log: vi.fn() },
    }
  })

vi.mock('@/app/renderer-application', async () => {
  const { GenerationRuntimeStore } = await import('@chatbox/core/generation')
  const { createRowSessionFixtureReads } = await import('./testing/row-session-fixture')
  return {
    rendererApplication: {
      generationRuntime: new GenerationRuntimeStore(),
      sessions: createRowSessionFixtureReads(getSessionMock),
    },
  }
})
vi.mock('@/stores/session/messages', () => ({
  submitNewUserMessageUnlocked: submitMock,
  insertMessage: insertMessageMock,
  modifyMessage: vi.fn(() => Promise.resolve()),
  attachLargeFileRagMetadata: vi.fn((_sessionId: string, message: Message) => Promise.resolve(message)),
}))
vi.mock('@/stores/session/generation', () => ({ _generateWithoutSessionLock: generateMock }))
vi.mock('@/packages/context-management', () => ({
  isCompactionInProgress: isCompactionInProgressMock,
  runCompactionWithUIState: runCompactionMock,
}))
vi.mock('@/lib/utils', () => ({ getLogger: () => log }))

import { resetSessionGenerationLocksForTests } from '@chatbox/core/generation'
import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { rendererApplication } from '@/app/renderer-application'
import {
  enqueueUserMessage,
  flushMessageQueueForTests,
  messageQueueStore,
  resetMessageQueueForTests,
  type QueuedCompactionRequest,
  type QueuedUserMessage,
} from './message-queue'
import { migratePersistedQueueToMainHost } from './message-queue-migration'

const generationRuntimeStore = rendererApplication.generationRuntime
const PERSIST_KEY = 'chatbox-message-queue-state'

function queuedMessage(id: string, body: string, anchor?: string): QueuedUserMessage {
  return {
    kind: 'message',
    id,
    message: { id, role: 'user', contentParts: [{ type: 'text', text: body }] },
    createdAt: 1700000000000,
    ...(anchor ? { conversationAnchorId: anchor } : {}),
  }
}

function queuedCompaction(id: string, anchor: string): QueuedCompactionRequest {
  return {
    kind: 'compaction',
    id,
    createdAt: 1700000000500,
    prompt: 'Keep exact paths.',
    force: true,
    conversationAnchorId: anchor,
  }
}

function persisted(): { queues: Record<string, unknown[]>; paused?: Record<string, string> } | null {
  const raw = globalThis.localStorage.getItem(PERSIST_KEY)
  return raw ? (JSON.parse(raw) as { queues: Record<string, unknown[]>; paused?: Record<string, string> }) : null
}

describe('renderer queue handoff to the main host', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetMessageQueueForTests()
    resetSessionGenerationLocksForTests()
    generationRuntimeStore.clear('s1')
    globalThis.localStorage.clear()
    getSessionMock.mockResolvedValue({
      id: 's1',
      name: 'Session',
      messages: [
        { id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'hi' }] },
        { id: 'a1', role: 'assistant', contentParts: [{ type: 'text', text: 'hello' }], finishReason: 'stop' },
      ],
    })
    submitMock.mockResolvedValue(undefined)
    isCompactionInProgressMock.mockReturnValue(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    resetMessageQueueForTests()
    resetSessionGenerationLocksForTests()
  })

  it('migrates each session separately: preserves ids/anchors, drops are logged, other sessions stay untouched', async () => {
    const migrateCalls: unknown[] = []
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe(BASIC_CHAT_RUNS.migrateQueue)
      migrateCalls.push(structuredClone(payload))
      const command = payload as { sessionId: string; items: { id: string }[] }
      if (command.sessionId === 's2') throw new Error('host write failed')
      return {
        sessionId: command.sessionId,
        migrated: command.items.map((item) => item.id),
        dropped: [{ id: 'img-1', reason: 'unsupported content part type: image' }],
      }
    })
    vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
    messageQueueStore.setState({
      queues: {
        s1: [queuedMessage('m1', 'hello', 'a1'), queuedCompaction('c1', 'a1'), queuedMessage('img-1', 'look', 'a1')],
        s2: [queuedMessage('m2', 'other', 'b2')],
      },
      paused: { s1: 'stopped', s2: 'stopped' },
    })

    const reports = await migratePersistedQueueToMainHost()

    expect(migrateCalls).toEqual([
      {
        sessionId: 's1',
        items: [
          expect.objectContaining({ kind: 'message', id: 'm1', conversationAnchorId: 'a1' }),
          expect.objectContaining({ kind: 'compaction', id: 'c1', prompt: 'Keep exact paths.', force: true, conversationAnchorId: 'a1' }),
          expect.objectContaining({ kind: 'message', id: 'img-1', conversationAnchorId: 'a1' }),
        ],
      },
      { sessionId: 's2', items: [expect.objectContaining({ kind: 'message', id: 'm2', conversationAnchorId: 'b2' })] },
    ])
    expect(reports).toEqual([
      {
        sessionId: 's1',
        migrated: ['m1', 'c1', 'img-1'],
        dropped: [{ id: 'img-1', reason: 'unsupported content part type: image' }],
      },
      { sessionId: 's2', migrated: [], dropped: [], failed: 'host write failed' },
    ])
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('img-1'))
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('s1'))
    // Only the migrated session's entry left persisted state; s2 (failed) remains untouched.
    expect(persisted()).toEqual({
      queues: { s2: [expect.objectContaining({ id: 'm2', conversationAnchorId: 'b2' })] },
      paused: { s2: 'stopped' },
    })
    expect(messageQueueStore.getState().queues.s1).toBeUndefined()
    expect(messageQueueStore.getState().queues.s2).toHaveLength(1)
  })

  it('stops the renderer drain the moment handoff starts and keeps it stopped afterward', async () => {
    let finish!: (result: unknown) => void
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const invoke = vi.fn(() => pending)
    vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
    // Idle session: without the handoff guard this drain would submit the message.
    enqueueUserMessage('s1', { id: 'm1', role: 'user', contentParts: [{ type: 'text', text: 'queued' }] }, 'a1')
    expect(messageQueueStore.getState().queues.s1).toHaveLength(1)

    const migration = migratePersistedQueueToMainHost()
    await Promise.resolve()
    expect(invoke).toHaveBeenCalledOnce()
    // The handoff started while the host write is still pending: the renderer's
    // drain must not deliver (or reinterpret) the item.
    await flushMessageQueueForTests()
    expect(submitMock).not.toHaveBeenCalled()
    expect(messageQueueStore.getState().queues.s1).toHaveLength(1)

    finish({ sessionId: 's1', migrated: ['m1'], dropped: [] })
    const reports = await migration
    expect(reports[0]).toMatchObject({ sessionId: 's1', migrated: ['m1'] })
    expect(messageQueueStore.getState().queues.s1).toBeUndefined()
    expect(persisted()).toBeNull()
    expect(submitMock).not.toHaveBeenCalled()
    // Even a stray late queue write for the handed-off session is never drained by the renderer.
    messageQueueStore.setState({ queues: { s1: [queuedMessage('late', 'late')] }, paused: {} })
    await flushMessageQueueForTests()
    expect(submitMock).not.toHaveBeenCalled()
  })

  it('falls back to the renderer drain when the host write fails, instead of leaving the session stuck', async () => {
    const invoke = vi.fn(async (_channel: string, payload: unknown) => {
      const command = payload as { sessionId: string; items: { id: string }[] }
      if (command.sessionId === 's1') throw new Error('host unavailable')
      return { sessionId: command.sessionId, migrated: command.items.map((item) => item.id), dropped: [] }
    })
    vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
    messageQueueStore.setState({
      queues: { s1: [queuedMessage('m1', 'keep me', 'a1')], s3: [queuedMessage('m3', 'move me', 'a3')] },
      paused: {},
    })

    const reports = await migratePersistedQueueToMainHost()

    expect(reports).toEqual([
      { sessionId: 's1', migrated: [], dropped: [], failed: 'host unavailable' },
      { sessionId: 's3', migrated: ['m3'], dropped: [] },
    ])
    // Right after the failed write the localStorage copy is still exactly what it was.
    expect(persisted()).toEqual({
      queues: { s1: [expect.objectContaining({ id: 'm1', conversationAnchorId: 'a1' })] },
      paused: {},
    })
    // The failed claim is handed back, so the renderer's own drain - unchanged
    // from before this pass - delivers it rather than leaving it stuck until
    // the next app launch retries the migration.
    await flushMessageQueueForTests()
    expect(submitMock).toHaveBeenCalledOnce()
    expect(messageQueueStore.getState().queues.s1).toBeUndefined()
    expect(persisted()).toBeNull()
  })
})
