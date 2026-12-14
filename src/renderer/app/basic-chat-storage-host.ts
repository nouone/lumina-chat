import type { StoredSessionRecord } from '@chatbox/core/ports'
import type { BasicChatStorageRequest } from '@shared/basic-chat-runs'
import localforage from 'localforage'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'

declare global {
  interface Window {
    serveBasicChatStorage(handle: (request: BasicChatStorageRequest) => Promise<unknown>): void
  }
}

// Match DesktopPlatform's legacy keyspace. Deliberately avoid booting the
// ordinary renderer storage singleton or any of its write paths.
const records = localforage.createInstance({ name: 'chatboxstore' })
const recordPrefix = 'session:'
const reservedIds = new Set(['', 'new', 'undefined'])
const rows = new IndexedDBSessionRowStore()
const meta = new IndexedDBSessionMetaStorage()

window.serveBasicChatStorage(async (request) => {
  if (request.type === 'inventory') {
    const [rowIds, keys, metadata] = await Promise.all([
      rows.listSessionIds(),
      records.keys(),
      meta.getAllIncludingHidden(),
    ])
    const recordIds = keys.filter((key) => key.startsWith(recordPrefix)).map((key) => key.slice(recordPrefix.length))
    return [...new Set([...rowIds, ...recordIds, ...metadata.map((record) => record.id)])]
      .filter((id) => !reservedIds.has(id))
      .sort()
  }
  const [snapshot, raw, metadata] = await Promise.all([
    rows.readSnapshot(request.sessionId),
    records.getItem<string>(recordPrefix + request.sessionId),
    meta.getById(request.sessionId),
  ])
  const record: StoredSessionRecord | null = raw ? JSON.parse(raw) : null
  return { snapshot, record, metadata }
})
