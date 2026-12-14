import { beforeEach, describe, expect, it, vi } from 'vitest'

// The adapter only needs these two app-level modules; keep the test isolated
// from the real store and logger so it can simulate workloads directly.
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      getSettings: () => ({
        providers: {
          basalt: { apiHost: 'http://localhost:1234/v1' },
          openrouter: {},
        },
        customProviders: [],
      }),
    }),
    subscribe: () => () => {},
  },
}))
vi.mock('@/lib/utils', () => ({
  getLogger: () => ({ error: () => {}, info: () => {} }),
}))

import {
  inferenceScheduler,
  REMOTE_DEFAULT_CONCURRENCY,
  resolveProviderConcurrency,
  startInferenceRequest,
  syncInferenceProviders,
} from './inference-scheduling'

describe('inference-scheduling plumbing', () => {
  beforeEach(() => {
    syncInferenceProviders()
  })

  it('resolves concurrency limits: explicit, loopback, and remote defaults', () => {
    const settings = {
      providers: {
        'explicit-limit': { concurrencyLimit: 4 },
        'loopback-host': { apiHost: 'http://127.0.0.1:8080/v1' },
        'remote-host': { apiHost: 'https://api.example.com/v1' },
        'no-host': {},
      },
    }
    expect(resolveProviderConcurrency('explicit-limit', settings)).toBe(4)
    expect(resolveProviderConcurrency('loopback-host', settings)).toBe(1)
    expect(resolveProviderConcurrency('remote-host', settings)).toBe(REMOTE_DEFAULT_CONCURRENCY)
    expect(resolveProviderConcurrency('no-host', settings)).toBe(REMOTE_DEFAULT_CONCURRENCY)
    // Unknown providers fall back to the remote default.
    expect(resolveProviderConcurrency('brand-new', settings)).toBe(REMOTE_DEFAULT_CONCURRENCY)
  })

  it('simulated competing workloads: same provider queues, different providers run concurrently', () => {
    // basalt was registered by syncInferenceProviders with limit 1 (loopback);
    // openrouter got the remote default (uncapped/high).
    const first = startInferenceRequest('basalt', 'interactive', { sessionKey: 'session-a' })
    const second = startInferenceRequest('basalt', 'judge')
    const third = startInferenceRequest('openrouter', 'image')

    expect(first.status().state).toBe('running')
    expect(second.status().state).toBe('queued')
    expect(second.status().queuePosition).toBe(1)
    expect(third.status().state).toBe('running')

    first.markTerminated()
    expect(second.status().state).toBe('running')
    expect(third.status().state).toBe('running')

    second.markContinuation()
    third.markTerminated()
  })

  it('simulated scheduled/background work: priority order within one provider queue', () => {
    const chat = startInferenceRequest('basalt', 'interactive')
    expect(chat.status().state).toBe('running')

    const image = startInferenceRequest('basalt', 'image')
    const scheduled = startInferenceRequest('basalt', 'scheduled')
    const judge = startInferenceRequest('basalt', 'judge')

    // interactive > judge > scheduled > image, applied at request boundaries.
    expect(judge.status().queuePosition).toBe(1)
    expect(scheduled.status().queuePosition).toBe(2)
    expect(image.status().queuePosition).toBe(3)

    chat.markTerminated()
    expect(judge.status().state).toBe('running')
    expect(scheduled.status().queuePosition).toBe(1)
    expect(image.status().queuePosition).toBe(2)

    judge.markTerminated()
    scheduled.markContinuation()
    image.markTerminated()
  })

  it('simulated queued cancellation releases the slot for the next request', () => {
    const running = startInferenceRequest('basalt', 'interactive')
    const queued = startInferenceRequest('basalt', 'judge')
    expect(queued.status().state).toBe('queued')

    queued.cancel()
    expect(queued.status().state).toBe('done')

    running.markTerminated()
    const next = startInferenceRequest('basalt', 'scheduled')
    expect(next.status().state).toBe('running')
    next.markTerminated()
  })

  it('nested-call deadlock prevention works through the adapter', () => {
    const parent = startInferenceRequest('basalt', 'interactive', { sessionKey: 'session-n' })
    expect(parent.status().state).toBe('running')

    // Suspend the parent (releasing its slot and locks) and enqueue the
    // dependent judge review on the same provider.
    const child = parent.suspendForDependent({
      priority: 'judge',
      providerId: 'basalt',
      sessionKey: 'session-n',
    })
    expect(child.status().state).toBe('running')

    child.markTerminated()
    parent.resumeAfterDependent()
    expect(parent.status().state).toBe('running')
    parent.markTerminated()
  })

  it('registerProvider is applied for every configured provider at sync', () => {
    const spy = vi.spyOn(inferenceScheduler, 'registerProvider')
    syncInferenceProviders()
    const registered = spy.mock.calls.map(([id]) => id)
    expect(registered).toContain('basalt')
    expect(registered).toContain('openrouter')
    spy.mockRestore()
  })
})
