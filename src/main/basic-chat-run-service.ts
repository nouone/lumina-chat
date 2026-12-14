import { randomUUID } from 'node:crypto'
import { createInitialState, processStreamChunk, withSessionGenerationLock } from '@chatbox/core/generation'
import type { BasicChatRun, BasicChatSelection, BasicChatSession, BasicChatStorage } from '@shared/basic-chat-runs'
import type { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ModelInterface } from '@shared/models/types'
import { createMessage } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import type { ModelMessage } from 'ai'
import { z } from 'zod'

const readId = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase())
const sessionIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id !== 'new' && id !== 'undefined')
const selectionSchema = z
  .object({
    provider: z.string().trim().min(1).max(256),
    modelId: z.string().trim().min(1).max(256),
  })
  .strict()
const commandSchema = z
  .object({
    sessionId: sessionIdSchema,
    commandId: readId,
    text: z
      .string()
      .max(100_000)
      .refine((text) => Boolean(text.trim())),
    suppressDesktopAutoRead: z.boolean().optional(),
  })
  .strict()

interface BasicChatProvider {
  model: Pick<ModelInterface, 'chatStream'>
  concurrency: number
}

export class BasicChatRunService {
  private readonly active = new Map<string, AbortController>()

  constructor(
    private readonly store: BasicChatStorage,
    private readonly scheduler: InferenceScheduler,
    private readonly resolveProvider: (selection: BasicChatSelection) => Promise<BasicChatProvider>,
    private readonly reportError: (error: unknown) => void
  ) {}

  async create(raw: unknown): Promise<BasicChatSession> {
    const session = { id: randomUUID(), selection: selectionSchema.parse(raw), runs: [] }
    await this.store.create(session)
    return session
  }

  async read(raw: unknown): Promise<BasicChatSession | undefined> {
    return (await this.store.read(sessionIdSchema.parse(raw)))?.session
  }

  hasActiveRuns(): boolean {
    return this.active.size > 0
  }

  cancel(raw: unknown): boolean {
    const controller = this.active.get(readId.parse(raw))
    if (!controller || controller.signal.aborted) return false
    controller.abort()
    return true
  }

  async send(raw: unknown): Promise<BasicChatRun> {
    const command = commandSchema.parse(raw)
    let accept!: (run: BasicChatRun) => void
    let reject!: (error: unknown) => void
    const admission = new Promise<BasicChatRun>((resolve, fail) => {
      accept = resolve
      reject = fail
    })
    let admitted = false
    void withSessionGenerationLock(command.sessionId, async () => {
      const read = await this.store.read(command.sessionId)
      if (!read) throw new Error('Chat session does not exist')
      const { session, revision, messages } = read
      if (session.runs.some((run) => run.commandId === command.commandId)) {
        throw new Error('Chat command was already admitted')
      }
      if (messages.some((message) => message.generating)) throw new Error('Chat session is generating')
      const provider = await this.resolveProvider(session.selection)
      const run: BasicChatRun = {
        id: randomUUID(),
        commandId: command.commandId,
        status: 'running',
        user: createMessage('user', command.text),
        reply: {
          ...createMessage('assistant'),
          generating: true,
          model: session.selection.modelId,
          suppressDesktopAutoRead: command.suppressDesktopAutoRead,
        },
      }
      const prompt: ModelMessage[] = messages.flatMap((message): ModelMessage[] => {
        const status = message.basicChatRun?.status
        if (status && status !== 'completed') return []
        if (message.role === 'user' || message.role === 'assistant' || message.role === 'system') {
          return [{ role: message.role, content: getMessageText(message) }]
        }
        return []
      })
      prompt.push({ role: 'user', content: command.text })
      await this.store.admit(session.id, run, revision)
      const controller = new AbortController()
      this.active.set(run.id, controller)
      admitted = true
      accept(structuredClone(run))
      try {
        await this.generate(session, run, provider, prompt, controller.signal)
      } finally {
        this.active.delete(run.id)
      }
    }).catch((error: unknown) => {
      if (admitted) this.reportError(error)
      else reject(error)
    })
    return await admission
  }

  private async generate(
    session: BasicChatSession,
    run: BasicChatRun,
    provider: BasicChatProvider,
    prompt: ModelMessage[],
    signal: AbortSignal
  ): Promise<void> {
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    try {
      this.scheduler.registerProvider(session.selection.provider, { concurrency: provider.concurrency })
      handle = this.scheduler.enqueue({
        priority: 'interactive',
        providerId: session.selection.provider,
        model: session.selection.modelId,
        sessionKey: session.id,
      })
      signal.addEventListener('abort', cancelQueued, { once: true })
      await handle.whenRunning()
      signal.throwIfAborted()
      const stream = provider.model.chatStream(prompt, {
        sessionId: session.id,
        conversationCacheKey: true,
        signal,
        agentMode: false,
      })
      let state = createInitialState()
      const callbacks = {
        onFileReceived: () => Promise.reject(new Error('Basic chat does not support generated attachments')),
      }
      let lastCheckpoint = 0
      for await (const part of stream) {
        signal.throwIfAborted()
        if (part.type === 'error') throw part.error
        if (part.type === 'finish' && part.finishReason === 'error')
          throw new Error('Provider reported a failed response')
        if (
          part.type !== 'text-start' &&
          part.type !== 'text-delta' &&
          part.type !== 'text-end' &&
          part.type !== 'finish'
        ) {
          continue
        }
        const result = await processStreamChunk(part, state, callbacks)
        state = result.state
        if (result.skipUpdate) continue
        run.reply.contentParts = state.contentParts
        run.reply.usage = state.usage
        if (Date.now() - lastCheckpoint >= 500) {
          await this.store.checkpoint(session.id, run)
          lastCheckpoint = Date.now()
        }
      }
      signal.throwIfAborted()
      run.status = 'completed'
    } catch (error) {
      run.status = signal.aborted ? 'canceled' : 'failed'
      if (!signal.aborted) {
        run.reply.error = 'Chat generation failed'
        this.reportError(error)
      }
    } finally {
      signal.removeEventListener('abort', cancelQueued)
      run.reply.generating = false
      try {
        await this.store.checkpoint(session.id, run)
      } finally {
        handle?.markTerminated()
      }
    }
  }
}
