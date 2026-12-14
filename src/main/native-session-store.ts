import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import {
  type SessionRowSqlBatchOptions,
  type SessionRowSqlBindValue,
  type SessionRowSqlDatabase,
  type SessionRowSqlStatement,
  SqlSessionRowStore,
} from '@chatbox/core'
import { RowBackedSessionRepository, SessionRowWriteQueue } from '@chatbox/core/application/session'
import {
  type SessionMetaRepositoryPort,
  type SessionRecordStorePort,
  SessionRowConflictError,
} from '@chatbox/core/ports'
import { sortSessionRecords } from '@chatbox/core/utils/session-sort'
import { type Client, createClient } from '@libsql/client'
import type { SessionMetaRecord } from '@shared/types'

type Params = SessionRowSqlBindValue[]
type JsonRow = { payload: string }

function revisionGuard(sessionId: string, expected: number | null) {
  return expected === null
    ? {
        sql: 'INSERT INTO session_row_revision_guard (value) SELECT 1 WHERE EXISTS (SELECT 1 FROM session_row_heads WHERE session_id = ? AND revision IS NOT NULL)',
        args: [sessionId],
      }
    : {
        sql: 'INSERT INTO session_row_revision_guard (value) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM session_row_heads WHERE session_id = ? AND revision = ? AND revision IS NOT NULL)',
        args: [sessionId, expected],
      }
}

/** Connection loss fails the current operation. The following request opens a
 * fresh connection without replaying a mutation with an unknown outcome. */
export class LibSqlSessionDatabase implements SessionRowSqlDatabase {
  private connection: { client: Client; ready: Promise<unknown> } | undefined

  constructor(
    private readonly filename: string,
    private readonly connect = createClient
  ) {}

  private async use<T>(action: (client: Client) => Promise<T>): Promise<T> {
    if (!this.connection) {
      const client = this.connect({ url: pathToFileURL(this.filename).href })
      const ready = client.execute('PRAGMA synchronous = FULL').catch((error: unknown) => {
        this.connection = undefined
        client.close()
        throw error
      })
      this.connection = { client, ready }
    }
    const connection = this.connection
    const { client, ready } = connection
    try {
      await ready
      return await action(client)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (
        this.connection === connection &&
        (client.closed || code?.startsWith('SQLITE_IOERR') || code === 'SQLITE_PROTOCOL')
      ) {
        this.connection = undefined
        if (!client.closed) client.close()
      }
      throw error
    }
  }

  close(): void {
    this.connection?.client.close()
  }

  execute(sql: string): Promise<void> {
    return this.use((client) => client.executeMultiple(sql))
  }

  query<T>(sql: string, params: Params = []): Promise<T[]> {
    return this.use(async (client) => (await client.execute({ sql, args: params })).rows as T[])
  }

  async executeBatch(input: Iterable<SessionRowSqlStatement>, options?: SessionRowSqlBatchOptions): Promise<void> {
    const statements = Array.from(input, ({ sql, params }) => ({ sql, args: params }))
    if (options?.resultRevision !== undefined) {
      statements.push({
        sql: 'INSERT OR REPLACE INTO session_row_heads (session_id, revision, mutation_id) VALUES (?, ?, ?)',
        args: [options.sessionId, options.resultRevision, randomUUID()],
      })
    }
    const expected = options?.expectedRevision
    if (options && expected !== undefined) statements.unshift(revisionGuard(options.sessionId, expected))
    try {
      await this.use((client) => client.batch(statements, 'write'))
    } catch (error) {
      if (options && expected !== undefined && (error as { code?: string }).code?.includes('CONSTRAINT')) {
        const [head] = await this.query<{ revision: number }>(
          'SELECT revision FROM session_row_heads WHERE session_id = ? AND revision IS NOT NULL',
          [options.sessionId]
        )
        const actual = head?.revision ?? null
        if (actual !== expected) throw new SessionRowConflictError(options.sessionId, expected, actual)
      }
      throw error
    }
  }
}

class SessionMetadata implements SessionMetaRepositoryPort {
  constructor(private readonly db: LibSqlSessionDatabase) {}
  initialize(): Promise<void> {
    return Promise.resolve()
  }
  async create(record: SessionMetaRecord) {
    await this.createMany([record])
  }
  createMany(records: SessionMetaRecord[]) {
    return this.db.executeBatch(
      records.map((record) => ({
        sql: 'INSERT OR REPLACE INTO desktop_session_meta VALUES (?, ?)',
        params: [record.id, JSON.stringify(record)],
      }))
    )
  }
  async update(id: string, updates: Partial<SessionMetaRecord>) {
    const patch = JSON.stringify(updates, (_key, value) => value ?? null)
    const [row] = await this.db.query<JsonRow>(
      'UPDATE desktop_session_meta SET payload = json_patch(payload, ?) WHERE id = ? RETURNING payload',
      [patch, id]
    )
    return row ? (JSON.parse(row.payload) as SessionMetaRecord) : null
  }
  async getById(id: string) {
    const [row] = await this.db.query<JsonRow>('SELECT payload FROM desktop_session_meta WHERE id = ?', [id])
    return row ? (JSON.parse(row.payload) as SessionMetaRecord) : null
  }
  async delete(id: string) {
    await this.db.query('DELETE FROM desktop_session_meta WHERE id = ?', [id])
  }
  deleteMany(ids: string[]) {
    return this.db.executeBatch(
      ids.map((id) => ({ sql: 'DELETE FROM desktop_session_meta WHERE id = ?', params: [id] }))
    )
  }
  async getAllIncludingHidden() {
    const rows = await this.db.query<JsonRow>('SELECT payload FROM desktop_session_meta')
    return rows.map((row) => JSON.parse(row.payload) as SessionMetaRecord).sort((a, b) => b.sortOrder - a.sortOrder)
  }
  async getAll() {
    return sortSessionRecords(await this.getAllIncludingHidden())
  }
  async getArchived() {
    return (await this.getAllIncludingHidden())
      .filter((record) => record.archivedAt !== undefined)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
  }
  async getPage(cursor = 0, limit = 50, folders: readonly string[] = []) {
    return this.page(sortSessionRecords(await this.getAllIncludingHidden(), folders), cursor, limit)
  }
  async getArchivedPage(cursor = 0, limit = 50) {
    return this.page(await this.getArchived(), cursor, limit)
  }
  private page(records: SessionMetaRecord[], cursor: number, limit: number) {
    const items = records.slice(cursor, cursor + limit)
    const end = cursor + items.length
    return { items, total: records.length, nextCursor: end < records.length ? end : null }
  }
  async getTotal() {
    return (await this.getAll()).length
  }
  async getAllTotal() {
    return (await this.getAllIncludingHidden()).length
  }
  async getArchivedTotal() {
    return (await this.getArchived()).length
  }
  async clear() {
    await this.db.query('DELETE FROM desktop_session_meta')
  }
}

export async function createNativeSessionStore(db: LibSqlSessionDatabase) {
  await db.execute(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS desktop_session_records (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS desktop_session_meta (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS desktop_session_authority (id INTEGER PRIMARY KEY CHECK (id = 1));
  `)
  const records: SessionRecordStorePort = {
    initialize: () => Promise.resolve(),
    async getRecord(id) {
      const [row] = await db.query<JsonRow>('SELECT payload FROM desktop_session_records WHERE id = ?', [id])
      return row ? JSON.parse(row.payload) : null
    },
    async setRecord(record) {
      await db.query('INSERT OR REPLACE INTO desktop_session_records VALUES (?, ?)', [
        record.id,
        JSON.stringify(record),
      ])
    },
    async removeRecord(id) {
      await db.query('DELETE FROM desktop_session_records WHERE id = ?', [id])
    },
    async listIds() {
      return (await db.query<{ id: string }>('SELECT id FROM desktop_session_records ORDER BY id')).map(({ id }) => id)
    },
  }
  const rows = new SqlSessionRowStore(db, randomUUID, { readByteBudget: 'none' })
  await rows.initialize()
  const meta = new SessionMetadata(db)
  const repository = Object.assign(
    new RowBackedSessionRepository({
      records,
      rows,
      writes: new SessionRowWriteQueue((_id, operation) => operation()),
    }),
    { meta }
  )
  return { rows, records, meta, repository, db }
}

export type NativeSessionStore = Awaited<ReturnType<typeof createNativeSessionStore>>
