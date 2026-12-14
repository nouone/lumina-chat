/**
 * Local inference scheduler core.
 *
 * Standalone, dependency-free, unit-testable module. It is not wired to any
 * dispatch call site or UI; callers drive request lifecycles through the
 * returned handles (e.g. with fake streams in tests).
 *
 * Guarantees:
 * - Scheduling is keyed by provider id. Each configured provider (local or
 *   remote) has one user-set concurrency limit.
 * - Admission is "fewer than the limit active for this providerId"; requests
 *   to different providers always run concurrently, requests to the same
 *   provider queue once its limit is reached.
 * - Priority order: interactive chat and approved interactive continuations
 *   > Judge reviews > scheduled runs > image generation. Priority is applied
 *   at request boundaries (enqueue/resume), never mid-stream.
 * - Aging prevents low-priority requests from starving: effective priority
 *   improves with queue age up to a cap.
 * - The queue is bounded; queued requests can be cancelled.
 * - Session-serialization and cache-identity locks are tracked separately
 *   from provider slots.
 * - Slots are released at confirmed termination or durable continuation, and
 *   are never held while waiting on dependent inference on the same provider
 *   (see suspendForDependent).
 */

export type InferencePriority = 'interactive' | 'judge' | 'scheduled' | 'image'

/** Lower is more eligible. Base weights before aging. */
export const PRIORITY_BASE: Record<InferencePriority, number> = {
  interactive: 0,
  judge: 100,
  scheduled: 200,
  image: 300,
}

export interface EnqueueSpec {
  priority: InferencePriority
  /** Provider to schedule against (local or remote). */
  providerId: string
  /** Model hint. */
  model?: string
  /** Optional session-serialization key (independent of the provider slot). */
  sessionKey?: string
  /** Optional cache-identity key (independent of the provider slot). */
  cacheKey?: string
}

export type RequestState = 'queued' | 'running' | 'suspended' | 'done'

export interface SchedulerStatus {
  id: string
  state: RequestState
  /** 1-based position in the priority-sorted queue; null when not queued. */
  queuePosition: number | null
  priority: InferencePriority
  /** Base priority adjusted by aging; lower is more eligible. */
  effectivePriority: number
  /** Display name of the resolved provider, when known. */
  providerName?: string
}

export interface ScheduledHandle {
  readonly id: string
  status(): SchedulerStatus
  /**
   * Resolves when the request transitions to running (immediately, on a
   * later microtask, if it is already running when called). If the request
   * is canceled before admission, the promise rejects: a canceled request
   * will never run, so awaiters are never left hanging.
   */
  whenRunning(): Promise<void>
  /** Cancel the request; releases any slot/locks if running. */
  cancel(): void
  /** Durable continuation: releases the provider slot and serialization locks. */
  markContinuation(): void
  /** Confirmed termination: releases the provider slot and serialization locks. */
  markTerminated(): void
  /**
   * Release the provider slot and serialization locks, then enqueue a
   * dependent request. This prevents the deadlock case where a parent holds
   * a slot while waiting on dependent inference on the same provider.
   */
  suspendForDependent(spec: EnqueueSpec): ScheduledHandle
  /** Re-enqueue a suspended parent after its dependent request completes. */
  resumeAfterDependent(): void
}

export interface SchedulerOptions {
  /** Maximum number of queued (not running) requests. Default 32. */
  maxQueued?: number
  /** Age per aging step, in ms. Default 60_000. */
  agingStepMs?: number
  /** Effective-priority points gained per aging step. Default 50. */
  agingStepPoints?: number
  /** Maximum aging bonus. Default 300 (enough to cross all tiers). */
  agingCap?: number
  /** Default concurrency limit for providers registered without one. Default 1. */
  defaultConcurrency?: number
  /** Injectable clock for tests. Default Date.now. */
  now?: () => number
}

interface ProviderInfo {
  name?: string
  concurrency: number
}

interface SchedulerRequest {
  id: string
  spec: EnqueueSpec
  state: RequestState
  enqueuedAt: number
  /** Settled when pump() admits the request, or rejected if canceled first. */
  admission: AdmissionGate
}

interface AdmissionGate {
  promise: Promise<void>
  resolve: () => void
  reject: (reason: Error) => void
}

const DEFAULTS = {
  maxQueued: 32,
  agingStepMs: 60_000,
  agingStepPoints: 50,
  agingCap: 300,
  defaultConcurrency: 1,
}

export class InferenceScheduler {
  private readonly opts: ResolvedOptions
  private readonly now: () => number
  /** providerId -> display name and concurrency limit, in registration order. */
  private readonly providers = new Map<string, ProviderInfo>()
  /** providerId -> holding request ids (provider slots). */
  private readonly slotHolders = new Map<string, string[]>()
  /** session key -> holding request id (separate from provider slots). */
  private readonly sessionHolders = new Map<string, string>()
  /** cache-identity key -> holding request id (separate from provider slots). */
  private readonly cacheHolders = new Map<string, string>()
  private readonly queue: SchedulerRequest[] = []
  private readonly requests = new Map<string, SchedulerRequest>()
  private nextId = 1

  constructor(options: SchedulerOptions = {}) {
    this.opts = {
      maxQueued: options.maxQueued ?? DEFAULTS.maxQueued,
      agingStepMs: options.agingStepMs ?? DEFAULTS.agingStepMs,
      agingStepPoints: options.agingStepPoints ?? DEFAULTS.agingStepPoints,
      agingCap: options.agingCap ?? DEFAULTS.agingCap,
      defaultConcurrency: options.defaultConcurrency ?? DEFAULTS.defaultConcurrency,
    }
    this.now = options.now ?? (() => Date.now())
  }

  /** Register a provider with an optional display name and concurrency limit. */
  registerProvider(providerId: string, options: { name?: string; concurrency?: number } = {}): void {
    this.providers.set(providerId, {
      name: options.name,
      concurrency: options.concurrency ?? this.opts.defaultConcurrency,
    })
  }

  enqueue(spec: EnqueueSpec): ScheduledHandle {
    if (this.queue.length >= this.opts.maxQueued) {
      throw new Error('inference scheduler: queue full')
    }
    if (!this.providers.has(spec.providerId)) {
      this.registerProvider(spec.providerId)
    }
    const req: SchedulerRequest = {
      id: `req-${this.nextId++}`,
      spec,
      state: 'queued',
      enqueuedAt: this.now(),
      admission: this.makeAdmissionGate(),
    }
    this.requests.set(req.id, req)
    this.queue.push(req)
    this.pump()
    return this.handleFor(req)
  }

  /**
   * Re-evaluate the queue after time passes (aging).
   * Call from a periodic timer when using the default clock.
   */
  tick(): void {
    this.pump()
  }

  /** A fresh admission gate: settles via admit()/cancel(), never blocks unattended. */
  private makeAdmissionGate(): AdmissionGate {
    let resolve!: () => void
    let reject!: (reason: Error) => void
    const promise = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Keep a cancellation rejection handled even if nobody awaits it.
    void promise.catch(() => {})
    return { promise, resolve, reject }
  }

  private effectivePriority(req: SchedulerRequest): number {
    const age = this.now() - req.enqueuedAt
    const bonus = Math.min(this.opts.agingCap, Math.floor(age / this.opts.agingStepMs) * this.opts.agingStepPoints)
    return PRIORITY_BASE[req.spec.priority] - bonus
  }

  private isActive(req: SchedulerRequest): boolean {
    const holders = this.slotHolders.get(req.spec.providerId) ?? []
    return holders.includes(req.id)
  }

  private isFree(req: SchedulerRequest): boolean {
    if (this.isActive(req)) return true
    const provider = this.providers.get(req.spec.providerId)
    const holders = this.slotHolders.get(req.spec.providerId) ?? []
    const slotFree = provider !== undefined && holders.length < provider.concurrency
    const sessionKey = req.spec.sessionKey
    const sessionFree =
      sessionKey === undefined || !this.sessionHolders.has(sessionKey) || this.sessionHolders.get(sessionKey) === req.id
    const cacheKey = req.spec.cacheKey
    const cacheFree =
      cacheKey === undefined || !this.cacheHolders.has(cacheKey) || this.cacheHolders.get(cacheKey) === req.id
    return slotFree && sessionFree && cacheFree
  }

  private admit(req: SchedulerRequest): void {
    req.state = 'running'
    req.admission.resolve()
    const holders = this.slotHolders.get(req.spec.providerId) ?? []
    holders.push(req.id)
    this.slotHolders.set(req.spec.providerId, holders)
    if (req.spec.sessionKey !== undefined) {
      this.sessionHolders.set(req.spec.sessionKey, req.id)
    }
    if (req.spec.cacheKey !== undefined) {
      this.cacheHolders.set(req.spec.cacheKey, req.id)
    }
    const index = this.queue.indexOf(req)
    if (index >= 0) this.queue.splice(index, 1)
  }

  private release(req: SchedulerRequest): void {
    const holders = this.slotHolders.get(req.spec.providerId) ?? []
    const index = holders.indexOf(req.id)
    if (index >= 0) holders.splice(index, 1)
    if (holders.length === 0) this.slotHolders.delete(req.spec.providerId)
    for (const [key, holder] of this.sessionHolders) {
      if (holder === req.id) this.sessionHolders.delete(key)
    }
    for (const [key, holder] of this.cacheHolders) {
      if (holder === req.id) this.cacheHolders.delete(key)
    }
    const queueIndex = this.queue.indexOf(req)
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1)
  }

  private pump(): void {
    let progressed = true
    while (progressed) {
      progressed = false
      const ordered = [...this.queue].sort((a, b) => this.effectivePriority(a) - this.effectivePriority(b))
      for (const req of ordered) {
        if (this.isFree(req)) {
          this.admit(req)
          progressed = true
          break
        }
      }
    }
  }

  private statusOf(req: SchedulerRequest): SchedulerStatus {
    const queuePosition = req.state === 'queued' ? this.pumpOrder().indexOf(req) + 1 : null
    const status: SchedulerStatus = {
      id: req.id,
      state: req.state,
      queuePosition,
      priority: req.spec.priority,
      effectivePriority: this.effectivePriority(req),
    }
    const name = this.providers.get(req.spec.providerId)?.name
    if (name !== undefined) status.providerName = name
    return status
  }

  private pumpOrder(): SchedulerRequest[] {
    return [...this.queue].sort((a, b) => this.effectivePriority(a) - this.effectivePriority(b))
  }

  private handleFor(req: SchedulerRequest): ScheduledHandle {
    const scheduler = this
    return {
      id: req.id,
      status: () => scheduler.statusOf(req),
      whenRunning: () => req.admission.promise,
      cancel() {
        if (req.state === 'done') return
        scheduler.release(req)
        req.state = 'done'
        // Rejects only when still queued; after admission the promise has
        // already resolved and rejecting is a no-op.
        req.admission.reject(new Error('inference scheduler: canceled before admission'))
      },
      markContinuation() {
        if (req.state === 'done' || req.state === 'suspended') return
        scheduler.release(req)
        req.state = 'done'
        scheduler.pump()
      },
      markTerminated() {
        if (req.state === 'done') return
        scheduler.release(req)
        req.state = 'done'
        scheduler.pump()
      },
      suspendForDependent(spec: EnqueueSpec) {
        // Durable continuation point: release the provider slot and the
        // serialization locks so the dependent request can start on the same
        // provider without deadlocking.
        scheduler.release(req)
        req.state = 'suspended'
        return scheduler.enqueue(spec)
      },
      resumeAfterDependent() {
        if (req.state !== 'suspended') return
        // Fresh scheduling epoch: priority applies at the request boundary.
        // The original admission promise is stale (already resolved during
        // the first run), so refresh the gate before re-queuing.
        req.admission = scheduler.makeAdmissionGate()
        req.state = 'queued'
        req.enqueuedAt = scheduler.now()
        scheduler.queue.push(req)
        scheduler.pump()
      },
    }
  }
}

interface ResolvedOptions {
  maxQueued: number
  agingStepMs: number
  agingStepPoints: number
  agingCap: number
  defaultConcurrency: number
}
