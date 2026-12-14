import {
  type SessionMetaRepositoryPort,
  type SessionRecordStorePort,
  type SessionRowCommit,
  SessionRowConflictError,
  type SessionRowImportIssue,
  type SessionRowImportPreparation,
  type SessionRowImportWriter,
  type SessionRowIterationRequest,
  type SessionRowStorePort,
  type SessionRowWriter,
  type SessionStoredRow,
} from '@chatbox/core/ports'
import type { SessionRecordV2 } from '@chatbox/core/session/session-tree'
import type { ElectronIPC } from '@shared/electron-types'
import {
  NATIVE_SESSION_CALL,
  sessionMetaMethods,
  sessionRecordMethods,
  sessionRowMethods,
} from '@shared/native-sessions'

type Reply = { value: unknown } | { conflict: [string, number | null, number | null] }

export function createNativeSessionPorts(ipc: ElectronIPC) {
  async function call<T>(target: string, method: string, ...args: unknown[]): Promise<T> {
    const reply: Reply = await ipc.invoke(NATIVE_SESSION_CALL, target, method, args)
    if ('conflict' in reply) throw new SessionRowConflictError(...reply.conflict)
    return reply.value as T
  }

  function remoteMethods<T>(target: string, methods: readonly string[]): T {
    return Object.fromEntries(
      methods.map((method) => [method, (...args: unknown[]) => call(target, method, ...args)])
    ) as T
  }

  function writer(handle: string): SessionRowWriter {
    return {
      appendThread: (thread) => call('handle', 'appendThread', handle, thread),
      appendMessage: (message) => call('handle', 'appendMessage', handle, message),
      publish: () => call('handle', 'publish', handle),
      dispose: () => call('handle', 'dispose', handle),
    }
  }

  const rows = {
    ...remoteMethods<SessionRowStorePort>('rows', sessionRowMethods),
    // AbortSignal stays local, as it is not transferable through Electron IPC.
    async prefetchThreadLinks({
      signal,
      ...request
    }: Parameters<NonNullable<SessionRowStorePort['prefetchThreadLinks']>>[0]) {
      signal?.throwIfAborted()
      await call('rows', 'prefetchThreadLinks', request)
      signal?.throwIfAborted()
    },
    async *iterateRows({ signal, ...request }: SessionRowIterationRequest): AsyncGenerator<SessionStoredRow> {
      signal?.throwIfAborted()
      const handle = await call<string>('rows', 'openIterator', request)
      try {
        for (;;) {
          signal?.throwIfAborted()
          const next = await call<{ items: SessionStoredRow[]; done: boolean }>('handle', 'next', handle)
          yield* next.items
          if (next.done) return
        }
      } finally {
        await call('handle', 'closeIterator', handle)
      }
    },
    async stageRows(commit: SessionRowCommit, expectedRevision: number | null): Promise<SessionRowWriter> {
      return writer(await call<string>('rows', 'stageRows', commit, expectedRevision))
    },
    async stageImportRows(record: SessionRecordV2, jobId: string): Promise<SessionRowImportWriter> {
      const {
        handle,
        candidateId,
        record: staged,
      } = await call<{ handle: string; candidateId: string; record: SessionRecordV2 }>(
        'rows',
        'stageImportRows',
        record,
        jobId
      )
      return {
        ...writer(handle),
        record: staged,
        candidateId,
        async appendRows(rows, onIssue) {
          const issues = await call<SessionRowImportIssue[]>('handle', 'appendRows', handle, rows)
          for (const issue of issues) onIssue?.(issue)
        },
        async prepare(onIssue, forks) {
          const { issues, result } = await call<{
            issues: SessionRowImportIssue[]
            result: SessionRowImportPreparation | undefined
          }>('handle', 'prepare', handle, forks)
          for (const issue of issues) onIssue?.(issue)
          return result
        },
      }
    },
  }

  return {
    rows,
    meta: remoteMethods<SessionMetaRepositoryPort>('meta', sessionMetaMethods),
    records: {
      ...remoteMethods<SessionRecordStorePort>('records', sessionRecordMethods),
      initialize: () => Promise.resolve(),
    },
  }
}
