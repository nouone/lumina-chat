import type { BlockedBrowserRequest } from '@shared/browser-origin'
import type { ToolAdmissionDecision } from '@shared/tool-admission'
import type { Message } from '@shared/types'

export type RunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'canceled' | 'interrupted'
export type RunEventKind = RunStatus | 'reply-linked' | 'browser-request-blocked' | 'tool-admission'
export interface RunEvent {
  sequence: number
  at: number
  kind: RunEventKind
  blockedRequest?: BlockedBrowserRequest
  admission?: ToolAdmissionDecision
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
  events: RunEvent[]
}

export function isRunActive(status: RunStatus) {
  return status === 'running' || status === 'waiting'
}

export function getActiveRunElapsed(run: Run, at: number): number {
  let elapsed = 0
  let activeSince: number | undefined = run.startedAt
  for (const event of run.events) {
    if (event.kind === 'running') {
      activeSince ??= event.at
    } else if (event.kind === 'waiting') {
      if (activeSince !== undefined) elapsed += Math.max(0, event.at - activeSince)
      activeSince = undefined
    }
  }
  return elapsed + (activeSince === undefined ? 0 : Math.max(0, (run.finishedAt ?? at) - activeSince))
}

export function countAdmittedRunCalls(run: Run): number {
  return new Set(run.events.flatMap(({ admission }) => admission?.outcome === 'allowed' ? [admission.toolCallId] : [])).size
}

export function createRunLedger(factory: IDBFactory, name = 'lumina-run-ledger', now = Date.now) {
  let opening: Promise<IDBDatabase> | undefined
  const listeners = new Set<() => void>()

  function open() {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 1)
      request.onupgradeneeded = () => {
        // A separate database means existing session databases require no rewrite.
        const store = request.result.createObjectStore('runs', { keyPath: 'id' })
        store.createIndex('reply', ['sessionId', 'replyId'], { unique: true })
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    return opening
  }

  async function transact<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, done: (value: T) => void) => void) {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('runs', mode)
      let result: T
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error ?? new Error('Run ledger transaction aborted'))
      work(transaction.objectStore('runs'), (value) => { result = value })
    })
  }

  function append(run: Run, kind: RunEventKind, at: number) {
    run.events.push({ sequence: (run.events.at(-1)?.sequence ?? 0) + 1, at, kind })
  }

  async function start(input: Pick<Run, 'sessionId' | 'userMessageId' | 'copilotId'>) {
    const id = JSON.stringify([input.sessionId, input.userMessageId])
    const created = await transact<Run | undefined>('readwrite', (store, done) => {
      const request = store.get(id)
      request.onsuccess = () => {
        if (request.result) return done(undefined)
        const run: Run = { ...input, id, status: 'running', startedAt: now(), events: [] }
        append(run, 'running', run.startedAt)
        store.add(run)
        done(run)
      }
    })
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
  }

  function setStatus(key: string | [string, string], status: RunStatus, usage?: Run['usage']) {
    return update(key, (run) => {
      if (run.status === status) return
      run.status = status
      run.usage = usage ?? run.usage
      if (!isRunActive(status)) run.finishedAt = now()
      return status
    })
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
    async recordAdmission(id: string, admission: ToolAdmissionDecision) {
      await transact<void>('readwrite', (store, done) => {
        const request = store.get(id)
        request.onsuccess = () => {
          const run = request.result as Run | undefined
          if (run) {
            append(run, 'tool-admission', now())
            run.events[run.events.length - 1].admission = admission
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
    linkReply: (id: string | [string, string], replyId: string, model?: Pick<Run, 'model' | 'provider'>) => update(id, (run) => {
      if (run.replyId === replyId) return
      run.replyId = replyId
      if (model) Object.assign(run, model)
      return 'reply-linked'
    }),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
