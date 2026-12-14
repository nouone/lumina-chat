import { readdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { BasicChatSession } from '@shared/basic-chat-runs'
import { MessageSchema } from '@shared/types/session'
import { z } from 'zod'

const snapshotSchema = z.object({
  id: z.string().uuid(),
  selection: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }),
  runs: z.array(
    z.object({
      id: z.string().uuid(),
      commandId: z.string().uuid(),
      status: z.enum(['running', 'completed', 'failed', 'canceled', 'interrupted']),
      user: MessageSchema,
      reply: MessageSchema,
    })
  ),
})

/** Retire each old snapshot after its rows are committed. A crash before the
 * rename retries the import against the durable marker on the session header. */
export async function importBasicChatSnapshots(
  directory: string,
  importSession: (session: BasicChatSession) => Promise<void>
): Promise<void> {
  let files: string[]
  try {
    files = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const source = join(directory, file)
    const snapshot = snapshotSchema.parse(JSON.parse(await readFile(source, 'utf8')))
    if (file !== `${snapshot.id}.json`) throw new Error('Basic chat snapshot identity mismatch')
    await importSession(snapshot)
    await rename(source, join(directory, `${snapshot.id}.migrated`))
  }
}
