import type { SessionRowSnapshot, StoredSessionRecord } from '@chatbox/core/ports'
import {
  collectHeaderResourceReferences,
  collectMessageReferences,
  type ResourceReference,
} from '@chatbox/core/resources'
import type { SessionMetaRecord } from '@shared/types'
import type { NativeSessionStore } from './native-session-store'

export interface DesktopSessionMigrationInput {
  snapshot: SessionRowSnapshot | null
  record: StoredSessionRecord | null
  metadata: SessionMetaRecord | null
}

interface LegacySessionReader {
  inventory(): Promise<string[]>
  read(id: string): Promise<DesktopSessionMigrationInput>
}

function signature(input: DesktopSessionMigrationInput) {
  const { snapshot, record, metadata } = input
  const references: ResourceReference[] = []
  if (snapshot) references.push(...collectHeaderResourceReferences(snapshot.record))
  if (record) {
    references.push(...collectHeaderResourceReferences(record))
    for (const message of record.messages) collectMessageReferences(message, record.id, references)
    for (const thread of record.threads ?? []) {
      for (const message of thread.messages) collectMessageReferences(message, record.id, references)
    }
  }
  for (const row of snapshot?.rows.messages ?? []) collectMessageReferences(row.message, row.sessionId, references)
  return JSON.stringify({
    record: record?.id,
    metadata: metadata?.id,
    snapshot: snapshot?.record.id,
    revision: snapshot?.revision,
    threads: snapshot?.rows.threads.map((row) => row.threadId).sort(),
    messages: snapshot?.rows.messages.map((row) => row.messageId).sort(),
    references: references.map((reference) => reference.storageKey).sort(),
  })
}

export async function promoteDesktopSessionStorage(
  store: NativeSessionStore,
  readLegacy: () => Promise<LegacySessionReader>
) {
  if ((await store.db.query('SELECT id FROM desktop_session_authority')).length) return
  const reader = await readLegacy()
  const ids = await reader.inventory()
  // Unpromoted data lives behind the same gate as an empty store. It may have
  // been staged from an older source before the feature was disabled.
  for (const id of await store.rows.listSessionIds()) await store.rows.deleteRows(id)
  for (const id of await store.records.listIds()) await store.records.removeRecord(id)
  await store.meta.clear()

  for (const id of ids) {
    const input = await reader.read(id)
    if (
      [input.snapshot?.record.id, input.record?.id, input.metadata?.id].some((key) => key !== undefined && key !== id)
    ) {
      throw new Error('Desktop session migration found an inconsistent identity')
    }
    if (input.snapshot) await store.rows.writeRows(input.snapshot)
    if (input.record) await store.records.setRecord(input.record)
    if (input.metadata) await store.meta.create(input.metadata)
    const [snapshot, record, metadata] = await Promise.all([
      store.rows.readSnapshot(id),
      store.records.getRecord(id),
      store.meta.getById(id),
    ])
    if (signature(input) !== signature({ snapshot, record, metadata })) {
      throw new Error('Desktop session migration verification failed')
    }
  }
  await store.db.query('INSERT INTO desktop_session_authority VALUES (1)')
}
