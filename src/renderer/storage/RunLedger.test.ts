import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { countAdmittedRunCalls, createRunLedger, getActiveRunElapsed } from './RunLedger'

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
