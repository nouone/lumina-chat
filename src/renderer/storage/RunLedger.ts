import type { BlockedBrowserRequest } from '@shared/browser-origin'
import type { RunStopKind } from '@shared/run-recovery'
import type { ToolAdmissionDecision } from '@shared/tool-admission'
import type { Message } from '@shared/types'

import { continuationProposal, isUsageAmount, RUN_APPROVAL_EXPIRY_MS, sumInference, UNATTENDED_RUN_LIMITS,
  type BudgetExtension, type InferenceAmount, type InferenceMeter, type InferenceReservation, type RunBudgetDecision, type RunBudgetLimits, type RunBudgetStop, type RunOrigin } from './RunBudget'

export type RunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'canceled' | 'interrupted' | 'budget-exhausted' | 'expired'
export type RunEventKind = RunStatus | 'reply-linked' | 'browser-request-blocked' | 'tool-admission' | 'inference-reserved' | 'inference-reconciled' | 'budget-extended'
export interface RunEvent {
  sequence: number
  at: number
  kind: RunEventKind
  requestId?: string
  attempt?: { id: string; extension: BudgetExtension }
  blockedRequest?: BlockedBrowserRequest
  admission?: ToolAdmissionDecision
}
export type UnknownOutcomeReason = 'result-invalid' | 'result-too-large' | 'not-serializable' | 'tool-error'
export interface ToolExecution {
  toolCallId: string
  outcome: 'intent' | 'approval-required' | 'completed' | 'Outcome unknown' | 'user-reviewed'
  reason?: UnknownOutcomeReason
}
export interface Run {
  id: string
  sessionId: string
  userMessageId: string
  sessionName?: string
  replyId?: string
  copilotId?: string
  model?: string
  provider?: string
  status: RunStatus
  startedAt: number
  finishedAt?: number
  usage?: Message['usage']
  origin?: RunOrigin
  limits?: RunBudgetLimits
  budgetStop?: RunBudgetStop
  approvalExpiresAt?: number
  approvalTimeoutMs?: number
  inference?: InferenceReservation[]
  toolExecutions?: ToolExecution[]
  /** Main-host runs report tool admission counts instead of one event per call. */
  toolCounts?: { admitted: number; denied: number; approvalRequired: number }
  events: RunEvent[]
}

interface RunAttempt {
  runId: string
  id: string
  startedAt: number
  extension?: BudgetExtension
}

export function isRunActive(status: RunStatus) {
  return status === 'running' || status === 'waiting'
}

export function getActiveRunElapsed(run: Run, at: number): number {
  let elapsed = 0
  let activeSince: number | undefined = run.startedAt
  for (const event of run.events) {
    if (event.at < run.startedAt) continue
    if (event.kind === 'running') {
      activeSince ??= event.at
    } else if (['waiting', 'completed', 'failed', 'canceled', 'interrupted', 'budget-exhausted', 'expired'].includes(event.kind)) {
      if (activeSince !== undefined) elapsed += Math.max(0, event.at - activeSince)
      activeSince = undefined
    }
  }
  return elapsed + (activeSince === undefined ? 0 : Math.max(0, (run.finishedAt ?? at) - activeSince))
}

export function countAdmittedRunCalls(run: Run): number {
  if (run.toolCounts) return run.toolCounts.admitted
  return new Set(run.events.flatMap(({ admission }) => admission?.outcome === 'allowed' ? [admission.toolCallId] : [])).size
}

export function hasUnsettledToolExecution(run: Run): boolean {
  return run.toolExecutions?.some(({ outcome }) => outcome === 'intent' || outcome === 'Outcome unknown') ?? false
}

export function unknownToolExecutions(run: Run): ToolExecution[] {
  return run.toolExecutions?.filter(({ outcome }) => outcome === 'Outcome unknown') ?? []
}

/** Whether resumeRun would let this interrupted run continue: it has a reply and no unsettled tool call. */
export function canResumeInterrupted(run: Run): boolean {
  return run.status === 'interrupted' && run.replyId !== undefined && !hasUnsettledToolExecution(run)
}

/** The stop that needs the user, if the run is stopped on one. Drives the tray notification. */
export function getRunStopKind(run: Run): RunStopKind | undefined {
  if (run.status !== 'interrupted' && run.status !== 'budget-exhausted') return
  if (unknownToolExecutions(run).length > 0) return 'outcome-unknown'
  return run.status === 'interrupted' ? 'interrupted' : 'budget-stopped'
}

export function createRunLedger(factory: IDBFactory, name = 'lumina-run-ledger', now = Date.now) {
  let opening: Promise<IDBDatabase> | undefined
  const listeners = new Set<() => void>()
  const approvalListeners = new Set<() => void>()

  function open() {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 2)
      request.onupgradeneeded = () => {
        // A separate database means existing session databases require no rewrite.
        if (!request.result.objectStoreNames.contains('runs')) {
          const runs = request.result.createObjectStore('runs', { keyPath: 'id' })
          runs.createIndex('reply', ['sessionId', 'replyId'], { unique: true })
        }
        const attempts = request.result.createObjectStore('attempts', { keyPath: ['runId', 'id'] })
        attempts.createIndex('run', 'runId')
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          opening = undefined
        }
        resolve(db)
      }
    })
    return opening
  }

  async function transact<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore, done: (value: T) => void, attempts?: IDBObjectStore) => void,
    withAttempts = false
  ) {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(
        withAttempts ? ['runs', 'attempts'] : 'runs',
        mode,
        mode === 'readwrite' ? { durability: 'strict' } : undefined
      )
      let result: T
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error ?? new Error('Run ledger transaction aborted'))
      work(transaction.objectStore('runs'), (value) => { result = value }, withAttempts ? transaction.objectStore('attempts') : undefined)
    })
  }

  function append(run: Run, kind: RunEventKind, at: number) {
    run.events.push({ sequence: (run.events.at(-1)?.sequence ?? 0) + 1, at, kind })
  }

  async function start(input: Pick<Run, 'sessionId' | 'userMessageId' | 'copilotId' | 'origin' | 'limits' | 'approvalTimeoutMs'>) {
    if (input.approvalTimeoutMs !== undefined && (!isUsageAmount(input.approvalTimeoutMs) || input.approvalTimeoutMs > 2 ** 31 - 1)) {
      throw new Error('Invalid approval timeout.')
    }
    for (const limit of Object.values(input.limits ?? {})) {
      if (!isUsageAmount(limit)) throw new Error('Invalid run budget limit.')
    }
    const origin = input.origin ?? 'interactive'
    const limits = { ...(origin === 'interactive' ? {} : UNATTENDED_RUN_LIMITS), ...input.limits }
    const id = JSON.stringify([input.sessionId, input.userMessageId])
    const created = await transact<Run | undefined>('readwrite', (store, done, attempts) => {
      const request = store.get(id)
      request.onsuccess = () => {
        if (request.result) return done(undefined)
        const run: Run = { ...input, id, origin, limits, status: 'running', startedAt: now(), events: [] }
        append(run, 'running', run.startedAt)
        store.add(run)
        attempts!.add({ runId: id, id: 'initial', startedAt: run.startedAt } satisfies RunAttempt)
        done(run)
      }
    }, true)
    if (created) listeners.forEach((listener) => listener())
    return created
  }

  async function update(key: string | [string, string], change: (run: Run) => RunEventKind | undefined) {
    const changed = await transact<boolean>('readwrite', (store, done) => {
      const request = typeof key === 'string' ? store.get(key) : store.index('reply').get(key)
      request.onsuccess = () => {
        const run = request.result as Run | undefined
        if (!run || !isRunActive(run.status)) return done(false)
        const event = change(run)
        if (!event) return done(false)
        append(run, event, now())
        store.put(run)
        done(true)
      }
    })
    if (changed) listeners.forEach((listener) => listener())
    return changed
  }

  function stop(run: Run, reason: RunBudgetStop, at: number) {
    run.budgetStop = reason
    run.status = reason === 'approvalExpired' ? 'expired' : 'budget-exhausted'
    run.finishedAt = at
    append(run, run.status, at)
  }

  function check(run: Run, at: number): RunBudgetDecision {
    if (!isRunActive(run.status)) return { allowed: false, reason: run.budgetStop ?? 'inactive' }
    if (run.status === 'waiting' && run.approvalExpiresAt !== undefined && at >= run.approvalExpiresAt) {
      stop(run, 'approvalExpired', at)
      return { allowed: false, reason: 'approvalExpired' }
    }
    const limit = run.limits?.activeMs
    if (limit === undefined) return { allowed: true }
    const remainingMs = limit - getActiveRunElapsed(run, at)
    if (remainingMs <= 0) {
      stop(run, 'activeMs', at)
      return { allowed: false, reason: 'activeMs' }
    }
    return { allowed: true, remainingMs }
  }

  async function authorize(
    key: string | [string, string],
    use: (run: Run, at: number) => RunBudgetStop | 'duplicate' | void,
    allowFinishedInteractive = false,
    mutates = true,
    requireSettledTools = false
  ): Promise<RunBudgetDecision> {
    let changed = false
    let approvalChanged = false
    const decision = await transact<RunBudgetDecision>('readwrite', (store, done) => {
      const request = typeof key === 'string' ? store.get(key) : store.index('reply').get(key)
      request.onsuccess = () => {
        const run = request.result as Run | undefined
        if (!run) return done({ allowed: false, reason: 'inactive' })
        if (requireSettledTools && hasUnsettledToolExecution(run)) {
          return done({ allowed: false, reason: 'outcomeUnknown' })
        }
        const at = now()
        const previousStatus = run.status
        const canUseFinished = allowFinishedInteractive && run.status === 'completed' && Object.keys(run.limits ?? {}).length === 0
        const available = canUseFinished ? { allowed: true } as const : check(run, at)
        if (!available.allowed) {
          if (run.status !== previousStatus) {
            changed = true
            approvalChanged = previousStatus === 'waiting'
            store.put(run)
          }
          return done(available)
        }
        const reason = use(run, at)
        if (reason && reason !== 'duplicate') stop(run, reason, at)
        if (reason !== 'duplicate' && (mutates || reason)) {
          changed = true
          approvalChanged = previousStatus === 'waiting' && run.status !== previousStatus
          store.put(run)
        }
        done(reason ? { allowed: false, reason } : available)
      }
    })
    if (changed) listeners.forEach((listener) => listener())
    if (approvalChanged) approvalListeners.forEach((listener) => listener())
    return decision
  }

  async function setStatus(
    key: string | [string, string],
    status: RunStatus,
    usage?: Run['usage'],
    waitingForApproval = false,
    toolCounts?: Run['toolCounts']
  ) {
    let approvalChanged = false
    const changed = await update(key, (run) => {
      if (toolCounts) run.toolCounts = toolCounts
      if (run.status === status) return
      approvalChanged = run.status === 'waiting' || status === 'waiting'
      run.status = status
      run.approvalExpiresAt = status === 'waiting' && waitingForApproval ? now() + (run.approvalTimeoutMs ?? RUN_APPROVAL_EXPIRY_MS) : undefined
      run.usage = usage ?? run.usage
      if (!isRunActive(status)) run.finishedAt = now()
      return status
    })
    if (changed && approvalChanged) approvalListeners.forEach((listener) => listener())
  }

  async function settleToolExecutions(
    id: string,
    toolCallId: string | undefined,
    from: ToolExecution['outcome'],
    to: ToolExecution['outcome'],
    reason?: UnknownOutcomeReason
  ) {
    const changed = await transact<boolean>('readwrite', (store, done) => {
      const request = store.get(id)
      request.onsuccess = () => {
        const run = request.result as Run | undefined
        if (!run) return done(false)
        let changed = false
        for (const execution of run.toolExecutions ?? []) {
          if (execution.outcome !== from || (toolCallId !== undefined && execution.toolCallId !== toolCallId)) continue
          execution.outcome = to
          if (reason) execution.reason = reason
          changed = true
        }
        if (changed) store.put(run)
        done(changed)
      }
    })
    if (changed) listeners.forEach((listener) => listener())
    return changed
  }

  async function list() {
    return transact<Run[]>('readonly', (store, done) => {
      const request = store.getAll()
      request.onsuccess = () => done((request.result as Run[]).sort((a, b) => b.startedAt - a.startedAt))
    })
  }

  return {
    start,
    list,
    get(id: string) {
      return transact<Run | undefined>('readonly', (store, done) => {
        const request = store.get(id)
        request.onsuccess = () => done(request.result as Run | undefined)
      })
    },
    findByReply(sessionId: string, replyId: string) {
      return transact<Run | undefined>('readonly', (store, done) => {
        const request = store.index('reply').get([sessionId, replyId])
        request.onsuccess = () => done(request.result as Run | undefined)
      })
    },
    checkBudget: (key: string | [string, string]) => authorize(key, () => undefined, false, false),
    async beginReview(id: string): Promise<boolean> {
      const accepted = await transact<boolean>('readwrite', (store, done) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (!run || run.status !== 'completed') return done(false)
          run.status = 'running'
          run.finishedAt = undefined
          append(run, 'running', now())
          store.put(run)
          done(true)
        }
      })
      if (accepted) listeners.forEach((listener) => listener())
      return accepted
    },
    async resumeRun(key: [string, string], attemptId: string = crypto.randomUUID()): Promise<RunBudgetDecision> {
      const interrupted = await transact<RunBudgetDecision | undefined>('readwrite', (store, done, attempts) => {
        const request = store.index('reply').get(key)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          // Other statuses keep their existing rules below.
          if (run?.status !== 'interrupted') return done(undefined)
          if (hasUnsettledToolExecution(run)) return done({ allowed: false, reason: 'outcomeUnknown' })
          const at = now()
          run.status = 'running'
          run.finishedAt = undefined
          append(run, 'running', at)
          store.put(run)
          attempts!.add({ runId: run.id, id: attemptId, startedAt: at } satisfies RunAttempt)
          done({ allowed: true })
        }
      }, true)
      if (interrupted) {
        if (interrupted.allowed) listeners.forEach((listener) => listener())
        return interrupted
      }
      return authorize(key, (run, at) => {
        if (run.status === 'waiting') {
          run.status = 'running'
          run.approvalExpiresAt = undefined
          append(run, 'running', at)
        }
      }, false, true, true)
    },
    listAttempts(id: string) {
      return transact<RunAttempt[]>('readonly', (_store, done, attempts) => {
        const request = attempts!.index('run').getAll(id)
        request.onsuccess = () => done((request.result as RunAttempt[]).sort((a, b) => a.startedAt - b.startedAt))
      }, true)
    },
    async extendBudget(id: string, extension: BudgetExtension, attemptId: string): Promise<boolean> {
      const extended = await transact<boolean>('readwrite', (store, done, attempts) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (!run || run.status !== 'budget-exhausted' || hasUnsettledToolExecution(run)) return done(false)
          const eligible = continuationProposal(run.limits, run.budgetStop)
          if (!eligible || eligible.dimension !== extension.dimension || eligible.previous !== extension.previous || eligible.next !== extension.next) return done(false)
          const at = now()
          run.limits = { ...run.limits, [extension.dimension]: extension.next }
          run.status = 'running'
          run.budgetStop = undefined
          run.finishedAt = undefined
          append(run, 'budget-extended', at)
          run.events.at(-1)!.attempt = { id: attemptId, extension }
          append(run, 'running', at)
          store.put(run)
          attempts!.add({ runId: id, id: attemptId, startedAt: at, extension } satisfies RunAttempt)
          done(true)
        }
      }, true)
      if (extended) listeners.forEach((listener) => listener())
      return extended
    },
    reserveTool(id: string, admission: ToolAdmissionDecision, options: { allowFinishedInteractive?: boolean; resumeApproved?: boolean } = {}) {
      return authorize(id, (run, at) => {
        const history = run.events.flatMap((event) => event.admission?.toolCallId === admission.toolCallId ? [event.admission] : [])
        const priorExecution = run.toolExecutions?.find(({ toolCallId }) => toolCallId === admission.toolCallId)
        if (priorExecution && priorExecution.outcome !== 'approval-required') return 'duplicate'
        const admitted = history.find((previous) => previous.outcome === 'allowed')
        if (admitted && (!options.resumeApproved || admitted.tool !== admission.tool ||
          history.findLast(({ outcome }) => outcome !== 'approved')?.outcome !== 'approval-required')) return 'duplicate'
        if (!admitted && run.limits?.toolCalls !== undefined && countAdmittedRunCalls(run) >= run.limits.toolCalls) return 'toolCalls'
        append(run, 'tool-admission', at)
        run.events.at(-1)!.admission = admission
        if (priorExecution) priorExecution.outcome = 'intent'
        else (run.toolExecutions ??= []).push({ toolCallId: admission.toolCallId, outcome: 'intent' })
      }, options.allowFinishedInteractive)
    },
    completeTool(id: string, toolCallId: string) {
      return settleToolExecutions(id, toolCallId, 'intent', 'completed')
    },
    markOutcomeUnknown(id: string, toolCallId: string, reason: UnknownOutcomeReason) {
      return settleToolExecutions(id, toolCallId, 'intent', 'Outcome unknown', reason)
    },
    recoverToolOutcomes(id: string) {
      return settleToolExecutions(id, undefined, 'intent', 'Outcome unknown')
    },
    /** Records that the user reviewed an unknown outcome. Resume may pass it; the call is never re-run. */
    resolveUnknownOutcome(id: string, toolCallId: string) {
      return settleToolExecutions(id, toolCallId, 'Outcome unknown', 'user-reviewed')
    },
    reserveInference(key: string | [string, string], id: string, estimate: InferenceAmount, meter?: InferenceMeter) {
      if (!isUsageAmount(estimate.tokens) || (estimate.costMicros !== undefined && !isUsageAmount(estimate.costMicros))) {
        throw new Error('Invalid inference reservation.')
      }
      return authorize(key, (run, at) => {
        const reservations = run.inference ??= []
        if (reservations.some((item) => item.id === id)) return 'duplicate'
        const totals = sumInference(reservations)
        if (run.limits?.tokens !== undefined && totals.tokens + estimate.tokens > run.limits.tokens) return 'tokens'
        if (run.limits?.costMicros !== undefined) {
          if (estimate.costMicros === undefined) return 'unknownPrice'
          if (totals.costMicros + estimate.costMicros > run.limits.costMicros) return 'costMicros'
        }
        reservations.push({ id, estimate, meter, startedAt: at })
        append(run, 'inference-reserved', at)
        run.events.at(-1)!.requestId = id
      })
    },
    async reconcileInference(id: string, requestId: string, reported: Partial<InferenceAmount>, interrupted = false) {
      await transact<void>('readwrite', (store, done) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          const reservation = run?.inference?.find((item) => item.id === requestId)
          if (!run || !reservation || reservation.charged) return done()
          const tokens = isUsageAmount(reported.tokens) ? reported.tokens : undefined
          const costMicros = isUsageAmount(reported.costMicros) ? reported.costMicros : undefined
          reservation.charged = { tokens: tokens ?? reservation.estimate.tokens, costMicros: costMicros ?? reservation.estimate.costMicros }
          reservation.source = interrupted ? 'interrupted'
            : tokens !== undefined && (costMicros !== undefined || reservation.estimate.costMicros === 0) ? 'provider'
              : tokens !== undefined || costMicros !== undefined ? 'partial' : 'estimated'
          const at = now()
          reservation.finishedAt = interrupted ? undefined : at
          append(run, 'inference-reconciled', at)
          run.events.at(-1)!.requestId = requestId
          const totals = sumInference(run.inference ?? [])
          if (isRunActive(run.status) && run.limits?.tokens !== undefined && totals.tokens > run.limits.tokens) stop(run, 'tokens', at)
          if (isRunActive(run.status) && run.limits?.costMicros !== undefined && totals.costMicros > run.limits.costMicros) stop(run, 'costMicros', at)
          store.put(run)
          done()
        }
      })
      listeners.forEach((listener) => listener())
    },
    async recordAdmission(id: string, admission: ToolAdmissionDecision, pausedExecution = false) {
      await transact<void>('readwrite', (store, done) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (run) {
            append(run, 'tool-admission', now())
            run.events.at(-1)!.admission = admission
            if (pausedExecution && admission.outcome === 'approval-required') {
              const execution = run.toolExecutions?.find(({ toolCallId }) => toolCallId === admission.toolCallId)
              if (execution?.outcome === 'intent') execution.outcome = 'approval-required'
            }
            store.put(run)
          }
          done()
        }
      })
      listeners.forEach((listener) => listener())
    },
    async recordBlockedRequest(blockedRequest: BlockedBrowserRequest) {
      await transact<void>('readwrite', (store, done) => {
        const request = store.get(blockedRequest.runId)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (run) {
            append(run, 'browser-request-blocked', now())
            run.events[run.events.length - 1].blockedRequest = blockedRequest
            store.put(run)
          }
          done()
        }
      })
      listeners.forEach((listener) => listener())
    },
    setStatus,
    interruptIfRunning: (id: string) => update(id, (run) => {
      if (run.status !== 'running') return
      run.status = 'interrupted'
      run.finishedAt = now()
      return 'interrupted'
    }),
    /** Puts a finished run back to running for a retried turn (same user message, new reply). */
    async reopen(id: string): Promise<boolean> {
      const reopened = await transact<boolean>('readwrite', (store, done, attempts) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (!run || isRunActive(run.status)) return done(false)
          const at = now()
          run.status = 'running'
          run.finishedAt = undefined
          run.budgetStop = undefined
          run.approvalExpiresAt = undefined
          append(run, 'running', at)
          store.put(run)
          attempts!.add({ runId: run.id, id: crypto.randomUUID(), startedAt: at } satisfies RunAttempt)
          done(true)
        }
      }, true)
      if (reopened) listeners.forEach((listener) => listener())
      return reopened
    },
    linkReply: (id: string | [string, string], replyId: string, model?: Pick<Run, 'model' | 'provider'>) => update(id, (run) => {
      if (run.replyId === replyId) return
      run.replyId = replyId
      if (model) Object.assign(run, model)
      return 'reply-linked'
    }),
    subscribeApprovalChanges(listener: () => void) {
      approvalListeners.add(listener)
      return () => { approvalListeners.delete(listener) }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
