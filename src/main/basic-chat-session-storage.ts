import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SessionEventBus } from '@chatbox/core/application/session'
import {
  SessionRowConflictError,
  type SessionRowImportIssue,
  type SessionRowImportWriter,
  type SessionRowWriter,
  type SessionStoredRow,
} from '@chatbox/core/ports'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import {
  NATIVE_SESSION_CALL,
  NATIVE_SESSION_EVENT,
  sessionMetaMethods,
  sessionRecordMethods,
  sessionRowMethods,
} from '@shared/native-sessions'
import { app, ipcMain, type WebContents } from 'electron'
import { importBasicChatSnapshots } from './basic-chat-run-store'
import { mainInferenceSchedulingEnabled } from './inference-scheduling'
import { openLegacySessionReader } from './legacy-session-reader'
import { promoteDesktopSessionStorage } from './native-session-migration'
import { createNativeSessionStore, LibSqlSessionDatabase, type NativeSessionStore } from './native-session-store'

const filename = () => join(app.getPath('userData'), 'desktop-sessions.sqlite')
let opening: Promise<NativeSessionStore> | undefined
const events = new SessionEventBus()
let promoted: Promise<boolean> | undefined

/** The run flag starts migration. A promoted profile keeps using SQLite even if
 * the flag is later turned off, so writes never silently fork into IndexedDB. */
export function usesNativeSessionStorage(): Promise<boolean> {
  if (mainInferenceSchedulingEnabled) return Promise.resolve(true)
  promoted ??= readAuthorityMarker().catch((error) => {
    promoted = undefined
    throw error
  })
  return promoted
}

async function readAuthorityMarker(): Promise<boolean> {
  if (!existsSync(filename())) return false
  const db = new LibSqlSessionDatabase(filename())
  try {
    const table = await db.query("SELECT 1 FROM sqlite_schema WHERE name = 'desktop_session_authority'")
    return table.length > 0 && (await db.query('SELECT id FROM desktop_session_authority')).length > 0
  } finally {
    db.close()
  }
}

function nativeStore(): Promise<NativeSessionStore> {
  opening ??= (async () => {
    const db = new LibSqlSessionDatabase(filename())
    try {
      const store = await createNativeSessionStore(db)
      let reader: Awaited<ReturnType<typeof openLegacySessionReader>> | undefined
      try {
        await promoteDesktopSessionStorage(store, async () => {
          if (!mainInferenceSchedulingEnabled) throw new Error('Desktop session storage has no authority marker')
          reader = await openLegacySessionReader()
          return reader
        })
      } finally {
        reader?.close()
      }
      promoted = Promise.resolve(true)
      return store
    } catch (error) {
      db.close()
      throw error
    }
  })().catch((error) => {
    opening = undefined
    throw error
  })
  return opening
}

export async function openBasicChatStorage() {
  const store = await nativeStore()
  const storage = new BasicChatSessionRows(store.repository, store.rows, events)
  await importBasicChatSnapshots(join(app.getPath('userData'), 'basic-chat-runs'), (session) =>
    storage.create(session, true)
  )
  await storage.recover()
  return storage
}

type Handle =
  | { kind: 'iterator'; iterator: AsyncIterator<SessionStoredRow> }
  | { kind: 'writer'; writer: SessionRowWriter | SessionRowImportWriter }

export function registerNativeSessionStorage(getOwner: () => WebContents | undefined) {
  const owners = new WeakMap<WebContents, Map<string, Handle>>()
  const methods = { rows: sessionRowMethods, meta: sessionMetaMethods, records: sessionRecordMethods }
  function handles(owner: WebContents) {
    let active = owners.get(owner)
    if (active) return active
    active = new Map<string, Handle>()
    owners.set(owner, active)
    const owned = active
    const cleanup = () => {
      for (const handle of owned.values()) {
        const cleanup = handle.kind === 'writer' ? handle.writer.dispose() : handle.iterator.return?.()
        void cleanup?.catch(() => undefined)
      }
      owned.clear()
    }
    owner.on('render-process-gone', cleanup)
    owner.once('destroyed', cleanup)
    return active
  }

  events.subscribe((event) => {
    const owner = getOwner()
    if (owner && !owner.isDestroyed()) owner.send(NATIVE_SESSION_EVENT, event)
  })

  ipcMain.handle(NATIVE_SESSION_CALL, async (event, target: string, method: string, raw: unknown) => {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame || !Array.isArray(raw)) {
      throw new Error('Invalid session storage request')
    }
    if (!(await usesNativeSessionStorage())) throw new Error('Native session storage is disabled')
    const store = await nativeStore()
    const owned = handles(owner)
    const args: unknown[] = raw
    try {
      if (target === 'handle') {
        const [id, ...values] = args
        const handle = typeof id === 'string' ? owned.get(id) : undefined
        if (!handle) {
          if (method === 'closeIterator' || method === 'dispose') return { value: undefined }
          throw new Error('Session storage handle is unavailable')
        }
        const value = await executeHandle(handle, method, values)
        if (method === 'closeIterator' || method === 'dispose') owned.delete(String(id))
        return { value }
      }
      if (target === 'rows' && method === 'openIterator') {
        const handle = randomUUID()
        owned.set(handle, {
          kind: 'iterator',
          iterator: store.rows.iterateRows(args[0] as Parameters<typeof store.rows.iterateRows>[0]),
        })
        return { value: handle }
      }
      if (target === 'rows' && (method === 'stageRows' || method === 'stageImportRows')) {
        const handle = randomUUID()
        if (method === 'stageRows') {
          const writer = await store.rows.stageRows(...(args as Parameters<typeof store.rows.stageRows>))
          owned.set(handle, { kind: 'writer', writer })
          return { value: handle }
        }
        const writer = await store.rows.stageImportRows(...(args as Parameters<typeof store.rows.stageImportRows>))
        owned.set(handle, { kind: 'writer', writer })
        return { value: { handle, candidateId: writer.candidateId, record: writer.record } }
      }
      if (
        (target === 'rows' || target === 'meta' || target === 'records') &&
        (methods[target] as readonly string[]).includes(method)
      ) {
        const surface = store[target]
        const operation = (surface as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]
        return { value: await operation.apply(surface, args) }
      }
      throw new Error('Unknown session storage operation')
    } catch (error) {
      if (error instanceof SessionRowConflictError) {
        return { conflict: [error.sessionId, error.expectedRevision, error.actualRevision] }
      }
      throw error
    }
  })
}

async function executeHandle(handle: Handle, method: string, args: unknown[]) {
  if (handle.kind === 'iterator') {
    if (method === 'closeIterator') return await handle.iterator.return?.()
    if (method === 'next') {
      const items: SessionStoredRow[] = []
      for (let index = 0; index < 16; index++) {
        const next = await handle.iterator.next()
        if (next.done) return { items, done: true }
        items.push(next.value)
      }
      return { items, done: false }
    }
  } else {
    const writer = handle.writer
    switch (method) {
      case 'appendThread':
        return await writer.appendThread(args[0] as Parameters<typeof writer.appendThread>[0])
      case 'appendMessage':
        return await writer.appendMessage(args[0] as Parameters<typeof writer.appendMessage>[0])
      case 'publish':
        return await writer.publish()
      case 'dispose':
        return await writer.dispose()
      case 'appendRows': {
        if (!('appendRows' in writer)) break
        const issues: SessionRowImportIssue[] = []
        await writer.appendRows(args[0] as Parameters<typeof writer.appendRows>[0], (issue) => issues.push(issue))
        return issues
      }
      case 'prepare': {
        if (!('prepare' in writer)) break
        const issues: SessionRowImportIssue[] = []
        const result = await writer.prepare(
          (issue) => issues.push(issue),
          args[0] as Parameters<typeof writer.prepare>[1]
        )
        return { result, issues }
      }
    }
  }
  throw new Error('Unknown session storage handle operation')
}
