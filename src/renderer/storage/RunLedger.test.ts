import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { continuationProposal } from './RunBudget'
import { canResumeInterrupted, countAdmittedRunCalls, createRunLedger, getActiveRunElapsed, getRunStopKind, type Run } from './RunLedger'

describe('Run ledger', () => {
  it('opens beside existing session data without adding legacy runs', async () => {
    const factory = new IDBFactory()
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = factory.open('sessions', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('legacy')
      request.onsuccess = () => resolve(request.result)
    })
    const transaction = db.transaction('legacy', 'readwrite')
    transaction.objectStore('legacy').put({ text: 'Earlier chat' }, 'legacy-session')
    await new Promise<void>((resolve) => { transaction.oncomplete = () => resolve() })
    expect(await createRunLedger(factory).list()).toEqual([])
    const legacy = await new Promise<unknown>((resolve) => {
      const read = db.transaction('legacy').objectStore('legacy').get('legacy-session')
      read.onsuccess = () => resolve(read.result)
    })
    expect(legacy).toEqual({ text: 'Earlier chat' })
    db.close()
  })

  it('adds the attempts store without rewriting version-one runs', async () => {
    const factory = new IDBFactory()
    const initial = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('v1', 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('runs', { keyPath: 'id' }).createIndex('reply', ['sessionId', 'replyId'], { unique: true })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const old = { id: 'old', sessionId: 's', userMessageId: 'u', startedAt: 0, status: 'completed', events: [] }
    await new Promise<void>((resolve, reject) => {
      const tx = initial.transaction('runs', 'readwrite')
      tx.objectStore('runs').add(old)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    initial.close()
    const ledger = createRunLedger(factory, 'v1')
    expect(await ledger.get('old')).toEqual(old)
    expect(await ledger.listAttempts('old')).toEqual([])
  })

  it('reopens a finished run for a retried turn and links the new reply', async () => {
    const store = createRunLedger(new IDBFactory())
    const run = (await store.start({ sessionId: 's', userMessageId: 'u' }))!
    await store.linkReply(run.id, 'first-reply')
    await store.setStatus(run.id, 'failed')
    expect(await store.start({ sessionId: 's', userMessageId: 'u' })).toBeUndefined()
    expect(await store.reopen(run.id)).toBe(true)
    await store.linkReply(run.id, 'retry-reply')
    const reopened = await store.get(run.id)
    expect(reopened).toMatchObject({ status: 'running', replyId: 'retry-reply' })
    expect(reopened?.finishedAt).toBeUndefined()
    expect(await store.reopen(run.id)).toBe(false) // already running
  })

  it('atomically deduplicates concurrent sends and retains ordered events after reopening', async () => {
    const factory = new IDBFactory()
    const a = createRunLedger(factory, 'test', () => 100)
    const b = createRunLedger(factory, 'test', () => 100)
    const send = { sessionId: 'session', userMessageId: 'message' }
    const started = await Promise.all([a.start(send), b.start(send)])
    const accepted = started.filter((run) => run !== undefined)
    expect(accepted).toHaveLength(1)
    const id = accepted[0].id
    await a.linkReply(id, 'assistant')
    await a.setStatus(['session', 'assistant'], 'waiting')
    await Promise.all([a.setStatus(id, 'completed'), b.setStatus(id, 'failed')])
    const [run] = await createRunLedger(factory, 'test').list()
    expect(run.id).toBe(id)
    expect(run.finishedAt).toBe(100)
    expect(['completed', 'failed']).toContain(run.status)
    expect(run.events.map(({ sequence, kind }) => [sequence, kind])).toEqual([
      [1, 'running'], [2, 'reply-linked'], [3, 'waiting'], [4, run.status],
    ])
    expect(await b.start(send)).toBeUndefined()
  })

  it('replays active time and call usage after an approval wait and database reopen', async () => {
    const factory = new IDBFactory()
    let time = 100
    const store = createRunLedger(factory, 'budget-time', () => time)
    const run = await store.start({ sessionId: 's', userMessageId: 'u' })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'reply')
    const admission = { tool: 'run_command', toolCallId: 'one', outcome: 'allowed', actionClass: 'unverifiable' } as const
    await store.recordAdmission(run.id, admission)
    time = 110
    await store.setStatus(run.id, 'waiting')
    time = 1000
    const reopened = createRunLedger(factory, 'budget-time', () => time)
    const [waiting] = await reopened.list()
    expect(getActiveRunElapsed(waiting, time)).toBe(10)
    await reopened.setStatus(['s', 'reply'], 'running')
    await reopened.recordAdmission(run.id, admission)
    await reopened.recordAdmission(run.id, { ...admission, toolCallId: 'nested' })
    time = 1015
    await reopened.setStatus(run.id, 'completed')
    const [completed] = await reopened.list()
    expect(getActiveRunElapsed(completed, time + 100)).toBe(25)
    expect(countAdmittedRunCalls(completed)).toBe(2)
  })

  it('atomically reserves competing requests and retains the first reservation across reopen', async () => {
    const factory = new IDBFactory()
    const a = createRunLedger(factory, 'inference-budget')
    const b = createRunLedger(factory, 'inference-budget')
    const run = await a.start({ sessionId: 's', userMessageId: 'u', limits: { tokens: 100 } })
    if (!run) throw new Error('Expected run')
    const both = await Promise.all([
      a.reserveInference(run.id, 'a', { tokens: 75, costMicros: 0 }),
      b.reserveInference(run.id, 'b', { tokens: 75, costMicros: 0 }),
    ])
    expect(both.filter(({ allowed }) => allowed)).toHaveLength(1)
    const [saved] = await createRunLedger(factory, 'inference-budget').list()
    expect(saved.status).toBe('budget-exhausted')
    expect(saved.budgetStop).toBe('tokens')
    expect(saved.inference).toHaveLength(1)
    const request = saved.inference![0].id
    await b.reconcileInference(run.id, request, { tokens: 63 })
    expect((await a.list())[0].inference?.[0]).toMatchObject({ charged: { tokens: 63, costMicros: 0 }, source: 'provider' })
  })

  it('records reported cost overages and refuses further dispatch', async () => {
    const store = createRunLedger(new IDBFactory())
    const run = await store.start({ sessionId: 's', userMessageId: 'u', origin: 'autonomous', limits: { costMicros: 1000 } })
    if (!run) throw new Error('Expected run')
    await expect(store.reserveInference(run.id, 'priced', { tokens: 100, costMicros: 900 }, 'priced')).resolves.toMatchObject({ allowed: true })
    await store.reconcileInference(run.id, 'priced', { tokens: 110, costMicros: 1200 })
    expect(await store.get(run.id)).toMatchObject({
      status: 'budget-exhausted', budgetStop: 'costMicros',
      inference: [{ meter: 'priced', source: 'provider', charged: { tokens: 110, costMicros: 1200 } }],
    })
    await expect(store.reserveInference(run.id, 'unmetered', { tokens: 1, costMicros: 0 }, 'local'))
      .resolves.toEqual({ allowed: false, reason: 'costMicros' })
  })

  it('charges estimates once, refuses unknown spend, and preserves the deadline across approval', async () => {
    let now = 0
    const store = createRunLedger(new IDBFactory(), 'limits', () => now)
    const run = await store.start({ sessionId: 's', userMessageId: 'u', origin: 'scheduled', limits: { activeMs: 1000, tokens: 100 } })
    if (!run) throw new Error('Expected run')
    await expect(store.reserveInference(run.id, 'a', { tokens: 25, costMicros: 0 })).resolves.toMatchObject({ allowed: true })
    await store.reconcileInference(run.id, 'a', {})
    await store.reconcileInference(run.id, 'a', { tokens: 5 })
    expect((await store.list())[0].inference?.[0]).toMatchObject({ charged: { tokens: 25 }, source: 'estimated' })
    now = 900
    await store.setStatus(run.id, 'waiting', undefined, true)
    now = 3000
    await expect(store.checkBudget(run.id)).resolves.toEqual({ allowed: true, remainingMs: 100 })
    await store.setStatus(run.id, 'running')
    await expect(store.reserveInference(run.id, 'b', { tokens: 20 })).resolves.toEqual({ allowed: false, reason: 'unknownPrice' })
  })

  it('expires persisted approvals and reuses a tool slot for the same call after resume', async () => {
    let now = 0
    const factory = new IDBFactory()
    const store = createRunLedger(factory, 'approval-expiry', () => now)
    const run = await store.start({ sessionId: 's', userMessageId: 'u', limits: { toolCalls: 1 } })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'reply')
    const action = { tool: 'run_command', toolCallId: 'one', outcome: 'allowed', actionClass: 'unverifiable' } as const
    expect((await store.reserveTool(run.id, action)).allowed).toBe(true)
    await expect(store.reserveTool(run.id, action)).resolves.toEqual({ allowed: false, reason: 'duplicate' })
    await store.recordAdmission(run.id, { ...action, outcome: 'approval-required' })
    await expect(store.reserveTool(run.id, action, { resumeApproved: true }))
      .resolves.toEqual({ allowed: false, reason: 'duplicate' })
    await store.recordAdmission(run.id, { ...action, outcome: 'approval-required' }, true)
    expect((await store.reserveTool(run.id, action, { resumeApproved: true })).allowed).toBe(true)
    await store.recordAdmission(run.id, { ...action, outcome: 'approval-required' }, true)
    await store.setStatus(run.id, 'waiting', undefined, true)
    now = 4 * 60 * 60_000
    const reopened = createRunLedger(factory, 'approval-expiry', () => now)
    await expect(reopened.resumeRun(['s', 'reply'])).resolves.toEqual({ allowed: false, reason: 'approvalExpired' })
    await expect(reopened.reserveTool(run.id, action)).resolves.toEqual({ allowed: false, reason: 'approvalExpired' })
    expect((await store.list())[0].status).toBe('expired')
  })

  it('lets a reviewed unknown outcome unblock resume without re-running the tool', async () => {
    const store = createRunLedger(new IDBFactory(), 'unknown-review')
    const run = await store.start({ sessionId: 's', userMessageId: 'u' })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'reply')
    const action = { tool: 'write_file', toolCallId: 'one', outcome: 'allowed', actionClass: 'unverifiable' } as const
    expect((await store.reserveTool(run.id, action)).allowed).toBe(true)
    await expect(store.resolveUnknownOutcome(run.id, 'one')).resolves.toBe(false)
    await store.recoverToolOutcomes(run.id)
    await expect(store.resumeRun(['s', 'reply'])).resolves.toEqual({ allowed: false, reason: 'outcomeUnknown' })
    await expect(store.resolveUnknownOutcome(run.id, 'one')).resolves.toBe(true)
    expect((await store.get(run.id))?.toolExecutions).toEqual([{ toolCallId: 'one', outcome: 'user-reviewed' }])
    expect((await store.resumeRun(['s', 'reply'])).allowed).toBe(true)
    await expect(store.reserveTool(run.id, action)).resolves.toEqual({ allowed: false, reason: 'duplicate' })
    await expect(store.reserveTool(run.id, action, { resumeApproved: true })).resolves.toEqual({ allowed: false, reason: 'duplicate' })
  })

  it('resumes an interrupted run as a new attempt only once no call is unsettled', async () => {
    const store = createRunLedger(new IDBFactory(), 'resume-interrupted')
    const run = await store.start({ sessionId: 's', userMessageId: 'u' })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'reply')
    const action = { tool: 'write_file', toolCallId: 'one', outcome: 'allowed', actionClass: 'unverifiable' } as const
    await store.reserveTool(run.id, action)
    await store.recoverToolOutcomes(run.id)
    await store.interruptIfRunning(run.id)
    expect(canResumeInterrupted((await store.get(run.id))!)).toBe(false)
    await expect(store.resumeRun(['s', 'reply'])).resolves.toEqual({ allowed: false, reason: 'outcomeUnknown' })
    expect((await store.get(run.id))?.status).toBe('interrupted')

    await store.resolveUnknownOutcome(run.id, 'one')
    expect(canResumeInterrupted((await store.get(run.id))!)).toBe(true)
    await expect(store.resumeRun(['s', 'reply'], 'second')).resolves.toEqual({ allowed: true })
    const resumed = (await store.get(run.id))!
    expect(resumed.status).toBe('running')
    expect(resumed.finishedAt).toBeUndefined()
    expect(resumed.events.at(-1)?.kind).toBe('running')
    expect((await store.listAttempts(run.id)).map(({ id }) => id)).toEqual(['initial', 'second'])
    await expect(store.reserveTool(run.id, action)).resolves.toEqual({ allowed: false, reason: 'duplicate' })
  })

  it('does not resume a run that was not interrupted', async () => {
    const store = createRunLedger(new IDBFactory(), 'resume-not-interrupted')
    const run = await store.start({ sessionId: 's', userMessageId: 'u' })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'reply')
    await store.setStatus(run.id, 'canceled')
    await expect(store.resumeRun(['s', 'reply'])).resolves.toEqual({ allowed: false, reason: 'inactive' })
    expect((await store.get(run.id))?.status).toBe('canceled')
  })

  it.each([
    ['interrupted', [], 'interrupted'],
    ['interrupted', [{ toolCallId: 'a', outcome: 'Outcome unknown' }], 'outcome-unknown'],
    ['budget-exhausted', [], 'budget-stopped'],
    ['budget-exhausted', [{ toolCallId: 'a', outcome: 'Outcome unknown' }], 'outcome-unknown'],
    ['interrupted', [{ toolCallId: 'a', outcome: 'user-reviewed' }], 'interrupted'],
    ['running', [{ toolCallId: 'a', outcome: 'Outcome unknown' }], undefined],
    ['completed', [{ toolCallId: 'a', outcome: 'Outcome unknown' }], undefined],
    ['canceled', [], undefined],
  ] as const)('reports the stop that needs the user: %s with %j is %s', (status, toolExecutions, kind) => {
    const run = { id: 'r', sessionId: 's', userMessageId: 'u', startedAt: 0, events: [], status, toolExecutions: [...toolExecutions] } as Run
    expect(getRunStopKind(run)).toBe(kind)
  })

  it('admits one confirmed continuation and retains charges and prior tool slots', async () => {
    let now = 0
    const store = createRunLedger(new IDBFactory(), 'budget-continuation', () => now)
    const run = await store.start({ sessionId: 's', userMessageId: 'u', limits: { tokens: 100 } })
    if (!run) throw new Error('Expected run')
    await store.reserveTool(run.id, { tool: 'read_file', toolCallId: 'committed', actionClass: 'read', outcome: 'allowed' })
    await store.completeTool(run.id, 'committed')
    await store.reserveInference(run.id, 'first', { tokens: 60, costMicros: 0 })
    await store.reconcileInference(run.id, 'first', { tokens: 50 })
    now = 10
    await store.reserveInference(run.id, 'denied', { tokens: 60, costMicros: 0 })
    const stopped = await store.get(run.id)
    const extension = continuationProposal(stopped?.limits, stopped?.budgetStop)
    if (!extension) throw new Error('Expected extension')
    now = 100
    const granted = await Promise.all([
      store.extendBudget(run.id, extension, 'attempt-1'),
      store.extendBudget(run.id, extension, 'attempt-2'),
    ])
    expect(granted.filter(Boolean)).toHaveLength(1)
    const resumed = (await store.get(run.id))!
    expect(resumed.inference).toHaveLength(1)
    expect(countAdmittedRunCalls(resumed)).toBe(1)
    expect(getActiveRunElapsed(resumed, 110)).toBe(20)
    expect(resumed.events.filter(({ kind }) => kind === 'budget-extended')).toHaveLength(1)
    expect(await store.listAttempts(run.id)).toMatchObject([
      { id: 'initial', startedAt: 0 }, { startedAt: 100, extension },
    ])
  })

  it('tracks only the current reply segment and does not interrupt approval waits', async () => {
    const store = createRunLedger(new IDBFactory())
    const run = await store.start({ sessionId: 's', userMessageId: 'u' })
    if (!run) throw new Error('Expected run')
    await store.linkReply(run.id, 'prefix')
    await store.linkReply(['s', 'prefix'], 'continuation')
    await store.setStatus(['s', 'prefix'], 'completed')
    await store.setStatus(['s', 'continuation'], 'waiting')
    await store.interruptIfRunning(run.id)
    expect((await store.list())[0].status).toBe('waiting')
    await store.setStatus(['s', 'continuation'], 'canceled')
    expect((await store.list())[0].status).toBe('canceled')
  })
})
