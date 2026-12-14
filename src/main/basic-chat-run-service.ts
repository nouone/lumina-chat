import { randomUUID } from 'node:crypto'
import { createInitialState, processStreamChunk, withSessionGenerationLock } from '@chatbox/core/generation'
import { validatedToolSchema } from '@chatbox/core/mcp/schema'
import type {
  BasicChatAuxiliaryCommand,
  BasicChatAuxiliaryPurpose,
  BasicChatAuxiliaryResult,
  BasicChatImagePaintResult,
  BasicChatRun,
  BasicChatSelection,
  BasicChatSession,
  BasicChatStorage,
} from '@shared/basic-chat-runs'
import type { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ModelInterface } from '@shared/models/types'
import { createMessage, type MessageContentParts, type SessionPromptContextSnapshot } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import type { ModelMessage, ToolSet } from 'ai'
import { z } from 'zod'
import type { BasicChatPromptPreparation, BasicChatPromptPreparationInput } from './basic-chat-prompt-preparation'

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
const auxiliaryCommandSchema = z
  .object({
    operationId: readId.optional(),
    purpose: z.enum(['autoTitle', 'summary', 'commandAssessment', 'ocr']),
    sessionId: sessionIdSchema.optional(),
    selection: selectionSchema.optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user', 'assistant']),
          content: z.union([
            z.string().max(100_000),
            z
              .array(
                z.union([
                  z.object({ type: z.literal('text'), text: z.string().max(100_000) }).strict(),
                  z.object({ type: z.literal('image'), image: z.string().max(10_000_000) }).strict(),
                ])
              )
              .min(1)
              .max(8),
          ]),
        })
      )
      .min(1)
      .max(64),
    tools: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(128),
          description: z.string().max(2000).optional(),
          inputSchema: z.record(z.string(), z.unknown()),
        })
      )
      .max(8)
      .optional(),
    maxSteps: z.number().int().min(1).max(4).optional(),
  })
  .strict()

const auxiliaryPriority: Record<BasicChatAuxiliaryPurpose, 'interactive' | 'scheduled'> = {
  autoTitle: 'interactive',
  summary: 'scheduled',
  commandAssessment: 'interactive',
  ocr: 'interactive',
}

const imagePaintCommandSchema = z
  .object({
    operationId: readId.optional(),
    selection: selectionSchema,
    prompt: z
      .string()
      .max(10_000)
      .refine((prompt) => Boolean(prompt.trim())),
    referenceImages: z.array(z.string().max(10_000_000)).max(8).optional(),
    num: z.number().int().min(1).max(8),
    aspectRatio: z.string().max(32).optional(),
  })
  .strict()

function buildAuxiliaryTools(tools: NonNullable<BasicChatAuxiliaryCommand['tools']>): ToolSet {
  const toolset: ToolSet = {}
  for (const tool of tools) {
    toolset[tool.name] = {
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: validatedToolSchema(tool.inputSchema),
    }
  }
  return toolset
}

interface BasicChatProvider {
  model: Pick<ModelInterface, 'chatStream' | 'paint'>
  concurrency: number
}

export class BasicChatRunService {
  private readonly active = new Map<string, AbortController>()

  constructor(
    private readonly store: BasicChatStorage,
    private readonly scheduler: InferenceScheduler,
    private readonly resolveProvider: (selection: BasicChatSelection) => Promise<BasicChatProvider>,
    private readonly reportError: (error: unknown) => void,
    private readonly resolveAuxiliarySelection: (
      purpose: BasicChatAuxiliaryPurpose
    ) => BasicChatSelection | undefined = () => undefined,
    /**
     * Main prompt dependency at the generation preparation seam. When absent the
     * run keeps the plain text prompt composition; when present it resolves the
     * frozen prompt-context snapshot and the instruction section for the turn.
     */
    private readonly preparePrompt?: (
      input: BasicChatPromptPreparationInput
    ) => Promise<BasicChatPromptPreparation>
  ) {}

  async create(raw: unknown): Promise<BasicChatSession> {
    const input = selectionSchema
      .extend({ copilotId: z.string().trim().min(1).max(256).optional() })
      .parse(raw)
    const { copilotId, ...selection } = input
    const session: BasicChatSession = {
      id: randomUUID(),
      selection,
      ...(copilotId ? { copilotId } : {}),
      runs: [],
    }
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
      const { session, revision, messages, settings } = read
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
      // Prompt preparation seam: resolve the frozen snapshot and the instruction
      // section from authoritative data before admission. A freshly captured or
      // reloaded snapshot is deferred until after admission, then written with a
      // fence on the post-admission revision so a late write never clobbers a
      // newer session state.
      let pendingSnapshot: SessionPromptContextSnapshot | undefined
      const preparation = this.preparePrompt
        ? await this.preparePrompt({
            session: { id: session.id, copilotId: session.copilotId },
            settings: settings ?? {},
            messages: [...messages, run.user],
            targetMsgIx: messages.length,
            persist: (snapshot) => {
              pendingSnapshot = snapshot
            },
          })
        : undefined
      const prompt: ModelMessage[] = messages.flatMap((message): ModelMessage[] => {
        const status = message.basicChatRun?.status
        if (status && status !== 'completed') return []
        if (message.role === 'user' || message.role === 'assistant' || message.role === 'system') {
          return [{ role: message.role, content: getMessageText(message) }]
        }
        return []
      })
      prompt.push({ role: 'user', content: command.text })
      if (preparation?.instructions) {
        prompt.unshift({ role: 'system', content: preparation.instructions })
      }
      await this.store.admit(session.id, run, revision)
      if (pendingSnapshot && this.store.updateSessionSettings) {
        // Late-write fencing: the snapshot lands only if the session still
        // matches the state right after admission; a conflict skips the write.
        const current = await this.store.read(session.id)
        if (current) {
          await this.store.updateSessionSettings(
            session.id,
            { sessionPromptContextSnapshot: pendingSnapshot },
            current.revision
          )
        }
      }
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

  /**
   * Runs one credential-bearing auxiliary model call (auto title, context
   * summary or command assessment) on the main side. The operation takes one
   * scheduler permit like an admitted run; cancellation propagates to the
   * transport and the terminal state is this call's result or failure. Model
   * objects, JS callbacks and tool closures stay in the owning process: only
   * portable prompt data and JSON tool schemas cross the boundary.
   */
  async auxiliary(raw: unknown): Promise<BasicChatAuxiliaryResult> {
    const command = auxiliaryCommandSchema.parse(raw)
    const operationId = command.operationId ?? randomUUID()
    const selection = command.selection ?? this.resolveAuxiliarySelection(command.purpose)
    if (!selection) throw new Error('No auxiliary model is configured')
    const provider = await this.resolveProvider(selection)
    const controller = new AbortController()
    this.active.set(operationId, controller)
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    try {
      this.scheduler.registerProvider(selection.provider, { concurrency: provider.concurrency })
      handle = this.scheduler.enqueue({
        priority: auxiliaryPriority[command.purpose],
        providerId: selection.provider,
        model: selection.modelId,
        sessionKey: `auxiliary-${operationId}`,
      })
      controller.signal.addEventListener('abort', cancelQueued, { once: true })
      await handle.whenRunning()
      controller.signal.throwIfAborted()
      const tools = command.tools?.length ? buildAuxiliaryTools(command.tools) : undefined
      const stream = provider.model.chatStream(
        // Roles and content shapes are already zod-validated; the generic map
        // result needs the discriminated ModelMessage union as its target type.
        command.messages.map(({ role, content }): ModelMessage => ({ role, content }) as ModelMessage),
        {
          sessionId: command.sessionId,
          signal: controller.signal,
          agentMode: false,
          ...(tools ? { tools, maxSteps: command.maxSteps ?? 1 } : {}),
        }
      )
      let state = createInitialState()
      const callbacks = {
        onFileReceived: () => Promise.reject(new Error('Auxiliary chat does not support generated attachments')),
      }
      for await (const part of stream) {
        controller.signal.throwIfAborted()
        if (part.type === 'error') throw part.error
        if (part.type === 'finish' && part.finishReason === 'error')
          throw new Error('Provider reported a failed response')
        if (
          part.type !== 'text-start' &&
          part.type !== 'text-delta' &&
          part.type !== 'text-end' &&
          part.type !== 'tool-call' &&
          part.type !== 'finish'
        ) {
          continue
        }
        const result = await processStreamChunk(part, state, callbacks)
        state = result.state
      }
      controller.signal.throwIfAborted()
      const text = state.contentParts
        .filter((part): part is Extract<MessageContentParts[number], { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('')
      const toolCalls = state.contentParts
        .filter(
          (part): part is Extract<MessageContentParts[number], { type: 'tool-call' }> => part.type === 'tool-call'
        )
        .map((part) => ({ toolName: part.toolName, args: part.args }))
      return { id: operationId, text, toolCalls }
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Auxiliary generation canceled')
      // Failures reach the caller as safe categories only; detail goes to the host log.
      this.reportError(error)
      throw new Error('Auxiliary generation failed')
    } finally {
      controller.signal.removeEventListener('abort', cancelQueued)
      this.active.delete(operationId)
      handle?.markTerminated()
    }
  }

  /**
   * Runs one credential-bearing image paint on the main side. The operation
   * takes one scheduler permit like an admitted run; cancellation propagates
   * to the provider transport and in-flight images reach the caller through
   * onProgress as they complete. Only portable request data crosses the
   * boundary; reference resolution, persistence, progress projection and
   * resumption stay with the owning image service.
   */
  async imagePaint(
    raw: unknown,
    onProgress: (event: { operationId: string; image: string }) => void = () => {}
  ): Promise<BasicChatImagePaintResult> {
    const command = imagePaintCommandSchema.parse(raw)
    const operationId = command.operationId ?? randomUUID()
    const provider = await this.resolveProvider(command.selection)
    const controller = new AbortController()
    this.active.set(operationId, controller)
    let handle: ReturnType<InferenceScheduler['enqueue']> | undefined
    const cancelQueued = () => {
      if (handle?.status().state === 'queued') handle.cancel()
    }
    try {
      this.scheduler.registerProvider(command.selection.provider, { concurrency: provider.concurrency })
      handle = this.scheduler.enqueue({
        priority: 'interactive',
        providerId: command.selection.provider,
        model: command.selection.modelId,
        sessionKey: `image-${operationId}`,
      })
      controller.signal.addEventListener('abort', cancelQueued, { once: true })
      await handle.whenRunning()
      controller.signal.throwIfAborted()
      const images = await provider.model.paint(
        {
          prompt: command.prompt,
          ...(command.referenceImages?.length
            ? { images: command.referenceImages.map((imageUrl) => ({ imageUrl })) }
            : {}),
          num: command.num,
          ...(command.aspectRatio ? { aspectRatio: command.aspectRatio } : {}),
        },
        controller.signal,
        (picBase64) => {
          if (controller.signal.aborted) return
          onProgress({ operationId, image: picBase64 })
        }
      )
      controller.signal.throwIfAborted()
      return { id: operationId, images }
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Image generation canceled')
      // Failures reach the caller as safe categories only; detail goes to the host log.
      this.reportError(error)
      throw new Error('Image generation failed')
    } finally {
      controller.signal.removeEventListener('abort', cancelQueued)
      this.active.delete(operationId)
      handle?.markTerminated()
    }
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
