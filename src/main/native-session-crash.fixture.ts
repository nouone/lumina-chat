import { randomUUID } from 'node:crypto'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import { BasicChatRunService } from './basic-chat-run-service'
import { createNativeSessionStore, LibSqlSessionDatabase } from './native-session-store'

async function main() {
  const [, , filename, phase] = process.argv
  const store = await createNativeSessionStore(new LibSqlSessionDatabase(filename))
  const storage = new BasicChatSessionRows(store.repository, store.rows)
  const service = new BasicChatRunService(
    storage,
    new InferenceScheduler(),
    async () => ({
      model: {
        async *chatStream() {
          if (phase === 'checkpoint') yield { type: 'text-delta', id: 'fixture', text: 'durable partial reply' }
          // Hold the stream until the parent forcibly stops the process.
          await new Promise<void>(() => undefined)
        },
        paint: async () => [],
      },
      concurrency: 1,
    }),
    (error) => {
      throw error
    }
  )
  const session = await service.create({ provider: 'test', modelId: 'test' })
  const command = { sessionId: session.id, commandId: randomUUID(), text: 'request before crash' }
  const admitted = await service.send(command)
  if (phase === 'checkpoint') {
    for (;;) {
      const read = await service.read(session.id)
      if (read?.runs[0].reply.contentParts.length) break
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }
  process.send?.({ command, admitted })
  // Keep the process alive so exiting always requires the parent's signal.
  setInterval(() => undefined, 1000)
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
  process.disconnect?.()
})
