import { RowBackedSessionRepository, SessionEventBus, SessionRowWriteQueue } from '@chatbox/core/application/session'
import { InMemorySessionRecordStore, InMemorySessionRowStore } from '@chatbox/core/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  dispose: vi.fn().mockResolvedValue(undefined),
  forSession: vi.fn(),
  clearBrowser: vi.fn(),
  abort: vi.fn(),
  cleanup: vi.fn(),
  syncTitleHeader: vi.fn().mockResolvedValue(undefined),
  cacheName: vi.fn().mockResolvedValue(undefined),
  cacheCapture: vi.fn().mockResolvedValue(undefined),
  cacheForget: vi.fn(),
}))
vi.mock('@/packages/conversation-cache', () => ({
  conversationCacheSync: {
    syncSessionName: mocks.cacheName,
    captureDeletedSessions: mocks.cacheCapture,
    forgetSessions: mocks.cacheForget,
  },
}))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { generationRuntime: { abort: mocks.abort } },
}))
vi.mock('@/packages/session-startup-recovery', () => ({ sessionStartupRecovery: { forget: mocks.cleanup } }))
vi.mock('@/platform', () => ({ default: { type: 'desktop', builtInBrowser: { forSession: mocks.forSession } } }))
vi.mock('@/stores/session/naming', () => ({
  clearSessionNameGenerationState: mocks.cleanup,
  syncSessionAutoTitle: vi.fn(),
  syncSessionAutoTitleOnOpen: mocks.syncTitleHeader,
}))
vi.mock('@/stores/sessionActivityStore', () => ({ clearSessionActivity: mocks.cleanup }))
vi.mock('@/stores/uiStore', () => ({
  uiStore: {
    getState: () => ({
      clearSessionWebBrowsing: mocks.cleanup,
      removeSessionKnowledgeBase: mocks.cleanup,
      clearSessionAgentMode: mocks.cleanup,
      clearSessionPanel: mocks.clearBrowser,
    }),
  },
}))

const { registerSessionUiEffects } = await import('./session-ui-effects')

describe('session browser cleanup', () => {
  it('routes committed row headers to title eligibility and skips writes without metadata or hidden writes', async () => {
    const rows = new InMemorySessionRowStore()
    const repository = new RowBackedSessionRepository({
      records: new InMemorySessionRecordStore(),
      rows,
      writes: new SessionRowWriteQueue((_id, action) => action()),
    })
    await repository.createSessionRows({ id: 'a', name: 'Untitled' }, [])
    const result = await repository.executeSessionCommand('a', {
      type: 'append',
      messages: [{ id: 'u', role: 'user', contentParts: [{ type: 'text', text: 'Hello' }] }],
    })
    if (result.kind !== 'rows') throw new Error('Expected row command')
    const events = new SessionEventBus()
    const unsubscribe = registerSessionUiEffects(events)
    const event = {
      type: 'session-command-committed' as const,
      delta: result.delta,
      meta: { id: 'a', name: 'Untitled' },
      metaRevision: result.delta.revision,
      preserveCachedGeneratingMessages: false,
    }
    await events.publish(event)
    expect(mocks.syncTitleHeader).toHaveBeenCalledWith(result.delta.header, expect.any(Function))
    expect(mocks.cacheName).toHaveBeenCalledWith(
      result.delta.sessionId,
      result.delta.header.name,
      result.delta.header,
      result.delta.previousHeader?.name
    )
    await events.publish({ ...event, meta: null })
    await events.publish({ ...event, delta: { ...result.delta, header: { ...result.delta.header, hidden: true } } })
    expect(mocks.syncTitleHeader).toHaveBeenCalledTimes(1)
    expect(mocks.cacheName).toHaveBeenCalledTimes(3)
    unsubscribe()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.forSession.mockReturnValue({ dispose: mocks.dispose })
  })

  it.each([{ ids: ['a'] }, { ids: ['a', 'b'] }])(
    'releases browser pages and UI state for deletion of $ids',
    async ({ ids }) => {
      const events = new SessionEventBus()
      const unsubscribe = registerSessionUiEffects(events)
      await events.publish({ type: 'session-deleted', ids })
      expect(mocks.forSession.mock.calls).toEqual(ids.map((id) => [id]))
      expect(mocks.clearBrowser.mock.calls).toEqual(ids.map((id) => [id]))
      expect(mocks.dispose).toHaveBeenCalledTimes(ids.length)
      unsubscribe()
      await events.publish({ type: 'session-deleted', ids: ['after-unsubscribe'] })
      expect(mocks.dispose).toHaveBeenCalledTimes(ids.length)
    }
  )

  it('keeps the page until deletion succeeds', async () => {
    const events = new SessionEventBus()
    const unsubscribe = registerSessionUiEffects(events)
    await events.publish({ type: 'session-will-delete', ids: ['a'], operation: 'session deletion' })
    expect(mocks.abort).toHaveBeenCalledWith('a', undefined, 'session-deleted')
    expect(mocks.dispose).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('resolves the cache target before the rows go away and forgets the chat after', async () => {
    const events = new SessionEventBus()
    const unsubscribe = registerSessionUiEffects(events)
    await events.publish({ type: 'session-will-delete', ids: ['a', 'b'], operation: 'bulk session deletion' })
    expect(mocks.cacheCapture).toHaveBeenCalledWith(['a', 'b'])
    expect(mocks.cacheForget).not.toHaveBeenCalled()
    await events.publish({ type: 'session-deleted', ids: ['a', 'b'] })
    expect(mocks.cacheForget).toHaveBeenCalledWith(['a', 'b'])
    unsubscribe()
  })
})
