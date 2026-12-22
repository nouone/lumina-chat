import type { KnowledgeBaseToolPort } from '@shared/tools/knowledge-base-toolset'
import { getDatabase } from './db'
import { readChunks, searchKnowledgeBase } from './file-loaders'

/** The knowledge_base tool's backend on the main host: the same queries the kb:* IPC handlers run. */
export const mainKnowledgeBaseToolPort: KnowledgeBaseToolPort = {
  search: async (kbId, query) => (await searchKnowledgeBase(kbId, query.trim())) as never,
  readFileChunks: async (kbId, chunks) => (chunks.length > 0 ? ((await readChunks(kbId, chunks)) as never) : []),
  async getFilesMeta(kbId, fileIds) {
    if (fileIds.length === 0) return []
    const rs = await getDatabase().execute({
      sql: `SELECT id, filename, chunk_count, total_chunks, status FROM kb_file WHERE kb_id = ? AND id IN (${fileIds.map(() => '?').join(',')})`,
      args: [kbId, ...fileIds],
    })
    return rs.rows.map((row) => ({
      id: Number(row.id),
      filename: String(row.filename),
      status: String(row.status),
      chunkCount: Number(row.chunk_count || 0),
      totalChunks: Number(row.total_chunks || 0),
    }))
  },
  async listFilesPaginated(kbId, offset, limit) {
    const rs = await getDatabase().execute({
      sql: 'SELECT id, filename, chunk_count, status FROM kb_file WHERE kb_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      args: [kbId, limit, offset],
    })
    return rs.rows.map((row) => ({
      id: Number(row.id),
      filename: String(row.filename),
      status: String(row.status),
      chunk_count: Number(row.chunk_count || 0),
    }))
  },
}
