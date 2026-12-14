import { describe, expect, it } from 'vitest'
import { type EnqueueSpec, InferenceScheduler, type ScheduledHandle } from './local-scheduler'

/**
 * Controllable fake stream: enqueues a request and exposes the lifecycle
 * points a real stream would hit (running, durable continuation, confirmed
 * termination, cancellation). No timers; the scheduler clock is injected.
 */
function fakeStream(scheduler: InferenceScheduler, spec: EnqueueSpec) {
  const handle: ScheduledHandle = scheduler.enqueue(spec)
  return {
    handle,
    get state() {
      return handle.status().state
    },
    get status() {
      return handle.status()
    },
    endWithContinuation() {
      handle.markContinuation()
    },
    endWithTermination() {
      handle.markTerminated()
    },
    cancel() {
      handle.cancel()
    },
  }
}

/** Fake-provider harness: a concurrency limit per provider id. */
function makeScheduler(now: () => number, defaultConcurrency = 1) {
  const scheduler = new InferenceScheduler({
    agingStepMs: 1_000,
    agingStepPoints: 25,
    agingCap: 300,
    defaultConcurrency,
    now,
  })
  for (const [id, name] of [
    ['basalt', 'Basalt Local'],
    ['lamina', 'Lamina Cloud'],
    ['openrouter', 'OpenRouter'],
  ] as const) {
    scheduler.registerProvider(id, { name })
  }
  return scheduler
}

describe('InferenceScheduler', () => {
  it('contention: one active request per provider slot, queue behind it, then admit', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const first = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
      sessionKey: 'session-1',
    })
    expect(first.state).toBe('running')

    const second = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
      sessionKey: 'session-2',
    })
    expect(second.state).toBe('queued')
    expect(second.status.queuePosition).toBe(1)

    first.endWithTermination()
    expect(second.state).toBe('running')
  })

  it('session-serialization locks are separate from provider slots', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const first = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
      sessionKey: 'session-1',
      cacheKey: 'cache-1',
    })
    expect(first.state).toBe('running')

    // A different provider is free, but the session key is still held.
    const sameSession = fakeStream(scheduler, {
      priority: 'judge',
      providerId: 'lamina',
      sessionKey: 'session-1',
    })
    expect(sameSession.state).toBe('queued')
    expect(sameSession.status.queuePosition).toBe(1)

    first.endWithContinuation()
    expect(sameSession.state).toBe('running')
  })

  it('aging: an old low-priority request overtakes fresh higher-priority ones', () => {
    let now = 0
    const scheduler = makeScheduler(() => now)
    const first = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
    })
    expect(first.state).toBe('running')

    const image = fakeStream(scheduler, { priority: 'image', providerId: 'basalt' })
    expect(image.status.effectivePriority).toBe(300)
    expect(image.state).toBe('queued')

    // Age past the cap: the image request reaches effective priority 0.
    now += 20_000
    expect(image.status.effectivePriority).toBe(0)

    const freshInteractive = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
    })
    // Ties break FIFO: the aged image request was enqueued first.
    first.endWithTermination()
    expect(image.state).toBe('running')
    expect(freshInteractive.state).toBe('queued')
  })

  it('queued cancellation removes the request and shifts queue positions', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const first = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
    })
    const second = fakeStream(scheduler, { priority: 'judge', providerId: 'basalt' })
    const third = fakeStream(scheduler, {
      priority: 'scheduled',
      providerId: 'basalt',
    })
    expect(second.status.queuePosition).toBe(1)
    expect(third.status.queuePosition).toBe(2)

    second.cancel()
    expect(second.state).toBe('done')
    expect(third.status.queuePosition).toBe(1)

    first.endWithTermination()
    expect(third.state).toBe('running')

    // Cancelling a running request releases its slot immediately.
    third.cancel()
    expect(third.state).toBe('done')
    const next = fakeStream(scheduler, { priority: 'image', providerId: 'basalt' })
    expect(next.state).toBe('running')
  })

  it('requests to different providers run concurrently', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const a = fakeStream(scheduler, { priority: 'interactive', providerId: 'basalt' })
    const b = fakeStream(scheduler, { priority: 'judge', providerId: 'lamina' })
    const c = fakeStream(scheduler, { priority: 'image', providerId: 'openrouter' })
    expect(a.state).toBe('running')
    expect(b.state).toBe('running')
    expect(c.state).toBe('running')
  })

  it('per-provider concurrency limits admit multiple concurrent requests', () => {
    const now = 0
    const scheduler = makeScheduler(() => now, 2)
    const first = fakeStream(scheduler, { priority: 'interactive', providerId: 'basalt' })
    const second = fakeStream(scheduler, { priority: 'judge', providerId: 'basalt' })
    expect(first.state).toBe('running')
    expect(second.state).toBe('running')

    // The third same-provider request waits for a slot.
    const third = fakeStream(scheduler, { priority: 'scheduled', providerId: 'basalt' })
    expect(third.state).toBe('queued')

    first.endWithTermination()
    expect(third.state).toBe('running')
  })

  it('image generation sits below interactive, judge, and scheduled in the queue', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const first = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
    })
    expect(first.state).toBe('running')

    const image = fakeStream(scheduler, { priority: 'image', providerId: 'basalt' })
    const judge = fakeStream(scheduler, { priority: 'judge', providerId: 'basalt' })
    const scheduled = fakeStream(scheduler, {
      priority: 'scheduled',
      providerId: 'basalt',
    })

    expect(judge.status.queuePosition).toBe(1)
    expect(scheduled.status.queuePosition).toBe(2)
    expect(image.status.queuePosition).toBe(3)
    expect(image.status.effectivePriority).toBe(300)

    first.endWithTermination()
    expect(judge.state).toBe('running')
    expect(scheduled.status.queuePosition).toBe(1)
    expect(image.status.queuePosition).toBe(2)
  })

  it('slot cleanup: termination and durable continuation release slots and locks', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const terminated = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
      sessionKey: 'session-t',
      cacheKey: 'cache-t',
    })
    terminated.endWithTermination()
    expect(terminated.state).toBe('done')

    // Slot, session key, and cache key are all free again.
    const afterTerminated = fakeStream(scheduler, {
      priority: 'scheduled',
      providerId: 'basalt',
      sessionKey: 'session-t',
      cacheKey: 'cache-t',
    })
    expect(afterTerminated.state).toBe('running')
    afterTerminated.endWithContinuation()

    const afterContinued = fakeStream(scheduler, {
      priority: 'image',
      providerId: 'basalt',
      sessionKey: 'session-t',
      cacheKey: 'cache-t',
    })
    expect(afterContinued.state).toBe('running')
  })

  it('nested-call deadlock prevention: dependent inference runs on the same provider', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const parent = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
      sessionKey: 'session-n',
    })
    expect(parent.state).toBe('running')

    // Suspend the parent (releasing its slot) and enqueue the dependent.
    const child = parent.handle.suspendForDependent({
      priority: 'judge',
      providerId: 'basalt',
      sessionKey: 'session-n',
    })
    // Without suspension the child would have been queued behind the parent;
    // suspendForDependent releases the slot so it starts immediately.
    expect(child.status().state).toBe('running')
    expect(parent.handle.status().state).toBe('suspended')

    child.markTerminated()
    parent.handle.resumeAfterDependent()
    expect(parent.handle.status().state).toBe('running')
    parent.endWithTermination()
    expect(parent.handle.status().state).toBe('done')
  })

  it('status: queue position, effective priority, and provider name', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const running = fakeStream(scheduler, {
      priority: 'interactive',
      providerId: 'basalt',
    })
    const status = running.status
    expect(status.providerName).toBe('Basalt Local')
    expect(status.queuePosition).toBeNull() // running, not queued

    const queued = fakeStream(scheduler, {
      priority: 'judge',
      providerId: 'basalt',
    })
    const queuedStatus = queued.status
    expect(queuedStatus.queuePosition).toBe(1)
    expect(queuedStatus.effectivePriority).toBe(100)
    expect(queuedStatus.providerName).toBe('Basalt Local')

    running.endWithTermination()
    expect(queued.state).toBe('running')
  })

  it('whenRunning: resolves on a later microtask when already admitted at call time', async () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const handle = scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    expect(handle.status().state).toBe('running')
    // A promise settled synchronously at enqueue still resolves on a
    // microtask when awaited; never blocks.
    await expect(handle.whenRunning()).resolves.toBeUndefined()
  })

  it('whenRunning: resolves once a slot frees for a queued request', async () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const first = scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    const second = scheduler.enqueue({ priority: 'judge', providerId: 'basalt' })
    expect(first.status().state).toBe('running')
    expect(second.status().state).toBe('queued')

    let admitted = false
    const running = second.whenRunning().then(() => {
      admitted = true
    })
    expect(admitted).toBe(false)

    first.markTerminated()
    await running
    expect(admitted).toBe(true)
    expect(second.status().state).toBe('running')
  })

  it('whenRunning: rejects when a queued request is canceled before admission', async () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    const queued = scheduler.enqueue({ priority: 'judge', providerId: 'basalt' })
    expect(queued.status().state).toBe('queued')

    const running = queued.whenRunning()
    queued.cancel()
    await expect(running).rejects.toThrow(/canceled before admission/)

    // Calling whenRunning() after cancellation rejects immediately too.
    await expect(queued.whenRunning()).rejects.toThrow(/canceled before admission/)
  })

  it('whenRunning: cancellation without an awaiter does not cause unhandled rejections', () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const handle = scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    // Never await whenRunning(); cancel must still settle the promise.
    handle.cancel()
    expect(handle.status().state).toBe('done')
  })

  it('whenRunning: resumeAfterDependent refreshes the gate; stays pending until the slot frees', async () => {
    const now = 0
    const scheduler = makeScheduler(() => now)
    const parent = scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    expect(parent.status().state).toBe('running')

    // Suspend the parent (releases its slot) and enqueue the dependent child,
    // which starts running and holds the provider slot.
    const child = parent.suspendForDependent({ priority: 'judge', providerId: 'basalt' })
    expect(child.status().state).toBe('running')
    expect(parent.status().state).toBe('suspended')

    // Resume the parent while the child still holds the slot: the parent
    // re-queues instead of being immediately re-admitted, so the refreshed
    // gate must stay pending until the slot frees.
    parent.resumeAfterDependent()
    expect(parent.status().state).toBe('queued')

    let admitted = false
    const running = parent.whenRunning().then(() => {
      admitted = true
    })
    expect(admitted).toBe(false)

    child.markTerminated()
    await running
    expect(admitted).toBe(true)
    expect(parent.status().state).toBe('running')
  })

  it('bounded queue rejects enqueue when full', () => {
    const now = 0
    const scheduler = new InferenceScheduler({ maxQueued: 1, now: () => now })
    scheduler.registerProvider('basalt', { name: 'Basalt Local', concurrency: 2 })
    const first = scheduler.enqueue({ priority: 'interactive', providerId: 'basalt' })
    expect(first.status().state).toBe('running')
    // One queued slot used by the second request; a third would overflow.
    const second = scheduler.enqueue({ priority: 'judge', providerId: 'basalt' })
    expect(second.status().state).toBe('running')
    const third = scheduler.enqueue({ priority: 'scheduled', providerId: 'basalt' })
    expect(third.status().state).toBe('queued')
    expect(() => scheduler.enqueue({ priority: 'image', providerId: 'basalt' })).toThrow(/queue full/)
  })
})
