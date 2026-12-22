import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import { SessionEventBus, SessionService, SessionWriteCoordinator } from '@chatbox/core/application/session'
import { createChatQueryClient, SessionQueryBridge } from '@chatbox/react'
import { BASIC_CHAT_RUNS, type BasicChatAuxiliaryPurpose } from '@shared/basic-chat-runs'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import type { SafetyLists } from '@shared/safety-lists'
import { DEFAULT_ALWAYS_ASK_COMMANDS } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/tool-policy'
import { resolveConversationPrompt } from '@shared/prompts/project-prompt'
import { createMessage, type Settings } from '@shared/types'
import type { ModelMessage } from 'ai'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryTools } from '@chatbox/core/application/memory'
import { createKnowledgeBaseToolSet } from '@shared/tools/knowledge-base-toolset'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { createBasicChatRunClient } from '@/packages/basic-chat-run-client'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { SessionTranscriptWindowController } from '../../packages/chatbox-react/src/query/session-transcript-window'
import type { BasicChatMcpHost, BasicChatToolExecutionInput } from './basic-chat-approval'
import { BasicChatRunService, watchStepStream } from './basic-chat-run-service'
import { importBasicChatSnapshots } from './basic-chat-run-store'
import type { BasicChatPromptPreparation, BasicChatPromptPreparationInput } from './basic-chat-prompt-preparation'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const text = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })
const command = (sessionId: string) => ({ sessionId, commandId: randomUUID(), text: 'Hello' })

afterEach(() => {
  for (const close of closeConnections.splice(0)) close()
  vi.unstubAllGlobals()
})

async function setup(
  chatStream: (prompt: ModelMessage[], options: ChatStreamOptions) => AsyncGenerator<ModelStreamPart>,
  concurrency = 1,
  resolveAuxiliarySelection?: (purpose: BasicChatAuxiliaryPurpose) => { provider: string; modelId: string } | undefined,
  paint: (
    params: { prompt: string; images?: { imageUrl: string }[]; num: number; aspectRatio?: string },
    signal?: AbortSignal,
    callback?: (picBase64: string) => void | Promise<void>
  ) => Promise<string[]> = async () => ['data:image/png;base64,AAAA'],
  preparePrompt?: (input: BasicChatPromptPreparationInput) => Promise<BasicChatPromptPreparation>,
  mirrorRun?: (event: import('@shared/basic-chat-runs').BasicChatRunMirrorEvent) => void
) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  function openRows() {
    const rows = new IndexedDBSessionRowStore()
    closeConnections.push(() => rows.close())
    const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
    return { rows, repository }
  }
  const { rows, repository } = openRows()
  const hostEvents = new SessionEventBus()
  const store = new BasicChatSessionRows(repository, rows, hostEvents)
  const transcriptRepository = openRows().repository
  const transcript = new SessionService(
    transcriptRepository,
    new SessionWriteCoordinator(transcriptRepository),
    new SessionEventBus(),
    { createId: randomUUID }
  )
  closeConnections.push(() => transcript.dispose())
  const scheduler = new InferenceScheduler()
  const enqueues = vi.spyOn(scheduler, 'enqueue')
  const resolve = vi.fn(async () => ({ model: { chatStream, paint }, concurrency }))
  const report = vi.fn()
  const service = new BasicChatRunService(store, scheduler, resolve, report, resolveAuxiliarySelection, preparePrompt, undefined, undefined, undefined, mirrorRun)
  const session = await service.create(selection)
  return { service, session, store, repository, openRows, transcript, hostEvents, scheduler, enqueues, resolve, report }
}

function connect(service: BasicChatRunService) {
  const { port1, port2 } = new MessageChannel()
  const operations = {
    [BASIC_CHAT_RUNS.create]: (value: unknown) => service.create(value),
    [BASIC_CHAT_RUNS.send]: (value: unknown) => service.send(value),
    [BASIC_CHAT_RUNS.requestSteer]: (value: unknown) => service.requestSteer(value),
    [BASIC_CHAT_RUNS.read]: (value: unknown) => service.read(value),
    [BASIC_CHAT_RUNS.cancel]: (value: unknown) => service.cancel(value),
    [BASIC_CHAT_RUNS.auxiliary]: (value: unknown) => service.auxiliary(value),
  }
  port1.on('message', async ({ id, channel, payload }) => {
    try {
      const value = await operations[channel as keyof typeof operations](payload)
      port1.postMessage({ id, value })
    } catch (error) {
      port1.postMessage({ id, error: (error as Error).message })
    }
  })
  const client = createBasicChatRunClient(
    (channel, payload) =>
      new Promise((resolve, reject) => {
        const id = randomUUID()
        const receive = (result: { id: string; error?: string; value: unknown }) => {
          if (result.id !== id) return
          port2.off('message', receive)
          if (result.error) reject(new Error(result.error))
          else resolve(result.value)
        }
        port2.on('message', receive)
        port2.postMessage({ id, channel, payload })
      })
  )
  const close = () => {
    port2.close()
    port1.close()
  }
  closeConnections.push(close)
  return { client, close }
}

describe('main-host basic chat', () => {
  it('mirrors run admission and terminal state for the renderer ledger gate', async () => {
    const mirrorRun = vi.fn()
    const provider = vi.fn(async function* () {
      yield text('done')
    })
    const { service, session } = await setup(provider, 1, undefined, undefined, undefined, mirrorRun)
    await service.send(command(session.id))
    await vi.waitFor(() => expect(mirrorRun).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' })))
    const statuses = mirrorRun.mock.calls.map(([event]) => event.status)
    expect(statuses).toContain('running')
    expect(statuses.at(-1)).not.toBe('running')
    const start = mirrorRun.mock.calls.find(([event]) => event.status === 'running')![0]
    expect(start.sessionId).toBe(session.id)
    expect(start.replyId).toBeTruthy()
    expect(start.userMessageId).toBeTruthy()
  })

  it('durably admits one turn, finishes while disconnected and reconnects with the same identities', async () => {
    const finish = gate()
    const provider = vi.fn(async function* () {
      yield text('partial')
      await finish.promise
      yield text(' reply')
    })
    const { service, session, enqueues, transcript, hostEvents } = await setup(provider)
    const unsubscribe = hostEvents.subscribe((event) => transcript.events.publish(structuredClone(event)))
    const query = createChatQueryClient()
    const bridge = new SessionQueryBridge(query, transcript, transcript.events)
    const controller = new SessionTranscriptWindowController({
      sessionId: session.id,
      pageSize: 20,
      source: { readTranscriptWindow: (request) => transcript.readSessionTranscriptWindow(request) },
    })
    const unregister = bridge.registerWindow(session.id, controller)
    closeConnections.push(() => {
      unregister()
      controller.close()
      bridge.dispose()
      query.clear()
      unsubscribe()
    })
    await controller.open()
    const layout = controller.getSnapshot().layout
    if (layout) controller.acknowledgeLayout(layout.requestId)
    const first = connect(service)
    const send = command(session.id)
    const clearDraft = vi.fn()
    const admittedResult = await first.client.send(send, clearDraft)
    if (!('user' in admittedResult)) throw new Error('Expected the first send to be admitted')
    const admitted = admittedResult
    expect(clearDraft).toHaveBeenCalledOnce()
    const readTranscript = () => transcript.readSessionTranscriptWindow({ sessionId: session.id, limit: 20 })
    expect((await readTranscript())?.messages.map((row) => row.messageId)).toEqual([
      admitted.user.id,
      admitted.reply.id,
    ])
    expect(admitted.user).toMatchObject({ role: 'user', contentParts: [{ type: 'text', text: 'Hello' }] })
    expect(admitted.reply).toMatchObject({ role: 'assistant', generating: true, contentParts: [] })
    expect(admitted.user.id).not.toBe(admitted.reply.id)
    await vi.waitFor(async () =>
      expect((await service.read(session.id))?.runs[0].reply.contentParts).toEqual([textPart('partial')])
    )
    first.close()

    const active = (await service.read(session.id))?.runs[0]
    expect(active).toMatchObject({ id: admitted.id, status: 'running' })
    expect(enqueues.mock.results[0].value.status().state).toBe('running')
    finish.resolve()
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))

    const second = connect(service)
    const restored = await second.client.read(session.id)
    expect(restored?.runs).toHaveLength(1)
    expect(restored?.runs[0]).toMatchObject({
      id: admitted.id,
      status: 'completed',
      user: { id: admitted.user.id },
      reply: { id: admitted.reply.id, generating: false, contentParts: [textPart('partial reply')] },
    })
    expect((await readTranscript())?.messages.at(-1)?.message.contentParts).toEqual([textPart('partial reply')])
    await vi.waitFor(() => {
      const reply = controller
        .getSnapshot()
        .pages.flatMap((page) => page.messages)
        .find((row) => row.messageId === admitted.reply.id)
      expect(reply?.message).toMatchObject({ generating: false, contentParts: [textPart('partial reply')] })
    })
    expect(provider).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Hello' }],
      expect.objectContaining({
        sessionId: session.id,
        conversationCacheKey: true,
      })
    )
    expect(enqueues).toHaveBeenCalledTimes(1)
    expect(enqueues.mock.results[0].value.status().state).toBe('done')
  })

  it('retains drafts and makes no writes for invalid, unknown, duplicate or unresolvable commands', async () => {
    const { service, session, resolve, enqueues } = await setup(async function* () {
      yield await Promise.resolve(text('ok'))
    })
    const { client } = connect(service)
    const clearDraft = vi.fn()
    const send = command(session.id)
    await expect(client.send({ ...send, text: ' ' }, clearDraft)).rejects.toThrow()
    await expect(client.send(command(randomUUID()), clearDraft)).rejects.toThrow('does not exist')
    resolve.mockRejectedValueOnce(new Error('Model unavailable'))
    await expect(client.send(send, clearDraft)).rejects.toThrow('Model unavailable')
    expect((await service.read(session.id))?.runs).toEqual([])
    expect(clearDraft).not.toHaveBeenCalled()
    expect(enqueues).not.toHaveBeenCalled()
    await client.send(send)
    await expect(client.send(send, clearDraft)).rejects.toThrow('already admitted')
    expect(clearDraft).not.toHaveBeenCalled()
    expect((await service.read(session.id))?.runs).toHaveLength(1)
    expect(enqueues).toHaveBeenCalledTimes(1)
  })

  it('serializes the same session and includes the previous turn in the next prompt', async () => {
    const first = gate()
    const provider = vi.fn(async function* () {
      await first.promise
      yield text('reply')
    })
    const { service, session, resolve, enqueues } = await setup(provider)
    await service.send(command(session.id))
    const next = service.send({ ...command(session.id), text: 'Again' })
    await Promise.resolve()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect((await service.read(session.id))?.runs).toHaveLength(1)
    first.resolve()
    await next
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[1].status).toBe('completed'))
    expect(provider).toHaveBeenLastCalledWith(
      [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'Again' },
      ],
      expect.objectContaining({ sessionId: session.id, conversationCacheKey: true })
    )
    expect(enqueues).toHaveBeenCalledTimes(2)
  })

  it('runs independent sessions concurrently within the provider limit and cancels queued work', async () => {
    const finish = gate()
    const provider = vi.fn(async function* () {
      await finish.promise
      yield text('done')
    })
    const { service, session, enqueues } = await setup(provider, 2)
    const second = await service.create(selection)
    const third = await service.create(selection)
    const [, , queued] = await Promise.all([session, second, third].map(({ id }) => service.send(command(id))))
    if (!('user' in queued)) throw new Error('Expected admission')
    expect(provider).toHaveBeenCalledTimes(2)
    expect(enqueues.mock.results.map(({ value }) => value.status().state)).toEqual(['running', 'running', 'queued'])
    expect(service.cancel(queued.id)).toBe(true)
    await vi.waitFor(async () => expect((await service.read(third.id))?.runs[0].status).toBe('canceled'))
    finish.resolve()
    await vi.waitFor(() => expect(service.hasActiveRuns()).toBe(false))
    expect(enqueues.mock.results.map(({ value }) => value.status().state)).toEqual(['done', 'done', 'done'])
    expect(provider).toHaveBeenCalledTimes(2)
  })

  it('holds the permit until a canceled stream exits, then releases after provider failure too', async () => {
    const unwind = gate()
    const provider = vi.fn(async function* (_messages: ModelMessage[], { signal }: ChatStreamOptions) {
      yield text('started')
      await unwind.promise
      if (signal?.aborted) return
      throw new Error('Provider failed')
    })
    const { service, session, enqueues } = await setup(provider)
    const active = await service.send(command(session.id))
    if (!('user' in active)) throw new Error('Expected admission')
    const next = await service.create(selection)
    await service.send(command(next.id))
    expect(service.cancel(active.id)).toBe(true)
    expect(enqueues.mock.results.map(({ value }) => value.status().state)).toEqual(['running', 'queued'])
    unwind.resolve()
    await vi.waitFor(async () => expect((await service.read(next.id))?.runs[0].status).toBe('failed'))
    expect((await service.read(session.id))?.runs[0]).toMatchObject({
      status: 'canceled',
      reply: { generating: false },
    })
    expect((await service.read(next.id))?.runs[0].reply).toMatchObject({
      generating: false,
      error: 'Chat generation failed',
    })
    expect(enqueues.mock.results.map(({ value }) => value.status().state)).toEqual(['done', 'done'])
  })

  it('imports and retires a legacy snapshot once even when retirement must be retried', async () => {
    const { store, transcript, service } = await setup(async function* () {
      yield await Promise.resolve(text('unused'))
    })
    const directory = await mkdtemp(join(tmpdir(), 'lumina-7a-import-'))
    const id = randomUUID()
    const run = {
      id: randomUUID(),
      commandId: randomUUID(),
      status: 'running',
      user: createMessage('user', 'legacy request'),
      reply: { ...createMessage('assistant', 'partial legacy reply'), generating: true },
    } as const
    const file = join(directory, `${id}.json`)
    try {
      await writeFile(file, JSON.stringify({ id, selection, runs: [run] }))
      await expect(
        importBasicChatSnapshots(directory, async (session) => {
          await store.create(session, true)
          throw new Error('Lost acknowledgement after commit')
        })
      ).rejects.toThrow('Lost acknowledgement')
      await importBasicChatSnapshots(directory, (session) => store.create(session, true))
      expect(await readdir(directory)).toEqual([`${id}.migrated`])
      const transcriptPage = await transcript.readSessionTranscriptWindow({ sessionId: id, limit: 20 })
      expect(transcriptPage?.messages.map((row) => row.messageId)).toEqual([run.user.id, run.reply.id])
      expect((await service.read(id))?.runs).toMatchObject([
        { id: run.id, status: 'interrupted', reply: { id: run.reply.id, generating: false } },
      ])
      await expect(service.send({ ...command(id), commandId: run.commandId })).rejects.toThrow('already admitted')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('uses the live project prompt in the actual main-host model request and inherits after clearing', async () => {
    const provider = vi.fn(async function* (_prompt: ModelMessage[]) {
      yield await Promise.resolve(text('host reply'))
    })
    const folders = [{ id: 'a', prompt: 'Alpha rules' }, { id: 'b', prompt: 'Beta rules' }]
    const settings = { defaultPrompt: 'Latest default', promptTemplates: [] }
    const { service, transcript } = await setup(provider, 1, undefined, undefined, async (input) => ({
      instructions: 'Workspace instructions',
      memoryScope: { type: 'global' }, memoryEnabled: false,
      conversationPrompt: resolveConversationPrompt(settings, folders, input.session),
    }))
    const existing = await transcript.createSession({
      name: 'Project chat', type: 'chat', settings: selection, folderId: 'a',
      messages: [createMessage('system', 'Old default'), createMessage('user', 'Earlier question')],
    })
    await service.send(command(existing.id))
    await vi.waitFor(async () => expect((await service.read(existing.id))?.runs[0].status).toBe('completed'))
    expect(provider.mock.calls[0][0].filter((message) => message.role === 'system').map((message) => message.content)).toEqual(['Workspace instructions', 'Alpha rules'])
    folders[0].prompt = ''
    await service.send(command(existing.id))
    await vi.waitFor(async () => expect((await service.read(existing.id))?.runs[1].status).toBe('completed'))
    expect(provider.mock.calls[1][0].filter((message) => message.role === 'system').map((message) => message.content)).toEqual(['Workspace instructions', 'Latest default'])
  })

  it('appends a main-host turn to an existing session created by the normal writer', async () => {
    const { service, transcript } = await setup(async function* () {
      yield await Promise.resolve(text('host reply'))
    })
    const seed = createMessage('user', 'renderer history')
    const existing = await transcript.createSession({
      name: 'Existing chat',
      type: 'chat',
      settings: selection,
      messages: [seed],
    })
    const run = await service.send(command(existing.id))
    if (!('user' in run)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(existing.id))?.runs[0].status).toBe('completed'))
    const page = await transcript.readSessionTranscriptWindow({ sessionId: existing.id, limit: 20 })
    expect(page?.messages.map((row) => row.messageId)).toEqual([seed.id, run.user.id, run.reply.id])
  })

  it('rejects admission if a normal transcript writer changed the revision', async () => {
    const { service, session, resolve, transcript } = await setup(async function* () {
      yield await Promise.resolve(text('unused'))
    })
    resolve.mockImplementationOnce(async () => {
      await transcript.insertMessage(session.id, createMessage('user', 'renderer edit'))
      return {
        model: {
          chatStream: async function* () {
            yield await Promise.resolve(text('unused'))
          },
          paint: async () => [],
        },
        concurrency: 1,
      }
    })
    const clearDraft = vi.fn()
    const { client } = connect(service)
    await expect(client.send(command(session.id), clearDraft)).rejects.toThrow('changed before')
    expect(clearDraft).not.toHaveBeenCalled()
    const page = await transcript.readSessionTranscriptWindow({ sessionId: session.id, limit: 20 })
    expect(page?.messages.map((row) => row.message.contentParts)).toEqual([[{ type: 'text', text: 'renderer edit' }]])
  })

  it('recovers a checkpointed run as interrupted after host restart without replaying it', async () => {
    const { service, session, repository, openRows, scheduler, resolve, report } = await setup(async function* () {
      yield await Promise.resolve(text('checkpoint'))
    })
    const admitted = await service.send(command(session.id))
    if (!('user' in admitted)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const writer = new SessionWriteCoordinator(repository)
    await writer.executeCommand(session.id, {
      type: 'update',
      messageId: admitted.reply.id,
      updater: (message) => {
        if (!message?.basicChatRun) throw new Error('Expected a durable checkpoint')
        return { ...message, generating: true, basicChatRun: { ...message.basicChatRun, status: 'running' } }
      },
    })
    resolve.mockClear()

    const reopened = openRows()
    const store = new BasicChatSessionRows(reopened.repository, reopened.rows)
    await store.recover()
    const restarted = new BasicChatRunService(store, scheduler, resolve, report)
    expect((await restarted.read(session.id))?.runs[0]).toMatchObject({
      id: admitted.id,
      status: 'interrupted',
      reply: {
        id: admitted.reply.id,
        generating: false,
        contentParts: [textPart('checkpoint')],
      },
    })
    await expect(restarted.send({ ...command(session.id), commandId: admitted.commandId })).rejects.toThrow(
      'already admitted'
    )
    expect((await service.read(session.id))?.runs).toHaveLength(1)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('runs an auxiliary operation on one permit and collects streamed text and tool calls', async () => {
    const provider = vi.fn(async function* (_prompt: ModelMessage[], _options: ChatStreamOptions) {
      yield text('Draft ')
      yield text('title')
      yield {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'submit_command_assessment',
        input: { decision: 'approve', riskFlags: [] },
      } as ModelStreamPart
      yield { type: 'finish', finishReason: 'stop' } as ModelStreamPart
    })
    const resolveAuxiliarySelection = vi.fn(() => selection)
    const { service, enqueues, resolve, report } = await setup(provider, 1, resolveAuxiliarySelection)
    const result = await service.auxiliary({
      purpose: 'commandAssessment',
      messages: [
        { role: 'system', content: 'Assess the command.' },
        { role: 'user', content: 'ls' },
      ],
      tools: [
        {
          name: 'submit_command_assessment',
          description: 'Submit the safety assessment.',
          inputSchema: {
            type: 'object',
            properties: { decision: { type: 'string' }, riskFlags: { type: 'array' } },
            required: ['decision', 'riskFlags'],
            additionalProperties: false,
          },
        },
      ],
    })
    expect(result).toMatchObject({
      text: 'Draft title',
      toolCalls: [{ toolName: 'submit_command_assessment', args: { decision: 'approve', riskFlags: [] } }],
    })
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(resolveAuxiliarySelection).toHaveBeenCalledWith('commandAssessment')
    expect(resolve).toHaveBeenCalledWith(selection)
    expect(report).not.toHaveBeenCalled()
    expect(enqueues).toHaveBeenCalledOnce()
    const spec = enqueues.mock.calls[0][0]
    expect(spec).toMatchObject({
      priority: 'interactive',
      providerId: selection.provider,
      model: selection.modelId,
    })
    expect(spec.sessionKey).toMatch(/^auxiliary-/)
    expect(enqueues.mock.results[0].value.status().state).toBe('done')
    const [prompt, streamOptions] = provider.mock.calls[0]
    expect(prompt).toEqual([
      { role: 'system', content: 'Assess the command.' },
      { role: 'user', content: 'ls' },
    ])
    expect(streamOptions).toMatchObject({ agentMode: false, maxSteps: 1 })
    expect(streamOptions.signal).toBeInstanceOf(AbortSignal)
    expect(streamOptions.tools).toBeDefined()
  })

  it('honors an explicit auxiliary selection and skips the fallback resolver', async () => {
    const provider = vi.fn(async function* () {
      yield await Promise.resolve(text('Summary body'))
    })
    const resolveAuxiliarySelection = vi.fn(() => selection)
    const { service, resolve } = await setup(provider, 1, resolveAuxiliarySelection)
    const result = await service.auxiliary({
      purpose: 'summary',
      selection: { provider: 'other-provider', modelId: 'other-model' },
      messages: [{ role: 'user', content: 'Summarize this conversation.' }],
    })
    expect(result.text).toBe('Summary body')
    expect(resolveAuxiliarySelection).not.toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledWith({ provider: 'other-provider', modelId: 'other-model' })
  })

  it('cancels an in-flight auxiliary operation and releases its permit', async () => {
    const unwind = gate()
    const provider = vi.fn(async function* () {
      yield text('started')
      await unwind.promise
      yield text(' more')
    })
    const { service, enqueues } = await setup(provider, 1, () => selection)
    const operationId = randomUUID()
    const pending = service.auxiliary({
      operationId,
      purpose: 'autoTitle',
      messages: [{ role: 'user', content: 'Name this chat.' }],
    })
    await vi.waitFor(() => expect(provider).toHaveBeenCalled())
    expect(service.cancel(operationId)).toBe(true)
    unwind.resolve()
    await expect(pending).rejects.toThrow('Auxiliary generation canceled')
    expect(enqueues).toHaveBeenCalledOnce()
    expect(enqueues.mock.results[0].value.status().state).toBe('done')
    await vi.waitFor(() => expect(service.hasActiveRuns()).toBe(false))
  })

  it('reports explicit failures for unavailable auxiliary dependencies', async () => {
    const unconfigured = await setup(async function* () {})
    await expect(
      unconfigured.service.auxiliary({
        purpose: 'summary',
        messages: [{ role: 'user', content: 'Summarize.' }],
      })
    ).rejects.toThrow('No auxiliary model is configured')
    expect(unconfigured.resolve).not.toHaveBeenCalled()
    expect(unconfigured.report).not.toHaveBeenCalled()

    const unavailable = await setup(async function* () {})
    unavailable.resolve.mockRejectedValueOnce(new Error('Model unavailable'))
    await expect(
      unavailable.service.auxiliary({
        purpose: 'autoTitle',
        selection,
        messages: [{ role: 'user', content: 'Name this chat.' }],
      })
    ).rejects.toThrow('Model unavailable')

    const failing = await setup(async function* () {
      yield text('partial summary')
      throw new Error('Provider failed mid-summary')
    })
    await expect(
      failing.service.auxiliary({
        purpose: 'summary',
        selection,
        messages: [{ role: 'user', content: 'Summarize.' }],
      })
    ).rejects.toThrow('Auxiliary generation failed')
    expect(failing.report).toHaveBeenCalledOnce()
  })

  it('runs an image paint operation on one permit and forwards in-flight progress', async () => {
    const paint = vi.fn(
      async (
        _params: { prompt: string; images?: { imageUrl: string }[]; num: number; aspectRatio?: string },
        _signal: AbortSignal | undefined,
        onProgress: ((picBase64: string) => void | Promise<void>) | undefined
      ) => {
        await onProgress?.('data:image/png;base64,PROGRESS')
        return ['data:image/png;base64,FINAL']
      }
    )
    const { service, enqueues, resolve, report } = await setup(async function* () {}, 1, undefined, paint)
    const operationId = randomUUID()
    const progress = vi.fn()
    const result = await service.imagePaint(
      {
        operationId,
        selection,
        prompt: 'a blue bird',
        referenceImages: ['data:image/png;base64,REF'],
        num: 1,
        aspectRatio: '1:1',
      },
      progress
    )
    expect(result).toEqual({ id: operationId, images: ['data:image/png;base64,FINAL'] })
    expect(progress).toHaveBeenCalledWith({ operationId, image: 'data:image/png;base64,PROGRESS' })
    expect(resolve).toHaveBeenCalledWith(selection)
    expect(report).not.toHaveBeenCalled()
    expect(enqueues).toHaveBeenCalledOnce()
    expect(enqueues.mock.calls[0][0]).toMatchObject({
      priority: 'interactive',
      providerId: selection.provider,
      model: selection.modelId,
    })
    expect(enqueues.mock.calls[0][0].sessionKey).toBe(`image-${operationId}`)
    expect(enqueues.mock.results[0].value.status().state).toBe('done')
    const [paintParams, signal, callback] = paint.mock.calls[0]
    expect(paintParams).toEqual({
      prompt: 'a blue bird',
      images: [{ imageUrl: 'data:image/png;base64,REF' }],
      num: 1,
      aspectRatio: '1:1',
    })
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(typeof callback).toBe('function')
  })

  it('cancels an in-flight image paint and releases its permit', async () => {
    const paint = vi.fn(
      (
        _params: { prompt: string; images?: { imageUrl: string }[]; num: number; aspectRatio?: string },
        signal?: AbortSignal
      ) =>
        new Promise<string[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('provider transport aborted')), { once: true })
        })
    )
    const { service, enqueues } = await setup(async function* () {}, 1, undefined, paint)
    const operationId = randomUUID()
    const pending = service.imagePaint({ operationId, selection, prompt: 'a blue bird', num: 1 })
    await vi.waitFor(() => expect(paint).toHaveBeenCalled())
    expect(service.cancel(operationId)).toBe(true)
    await expect(pending).rejects.toThrow('Image generation canceled')
    expect(enqueues).toHaveBeenCalledOnce()
    expect(enqueues.mock.results[0].value.status().state).toBe('done')
    await vi.waitFor(() => expect(service.hasActiveRuns()).toBe(false))
  })

  it('reports safe failure categories and rejects invalid paint commands', async () => {
    const failing = await setup(
      async function* () {},
      1,
      undefined,
      async () => {
        throw new Error('provider returned 401')
      }
    )
    await expect(failing.service.imagePaint({ selection, prompt: 'a blue bird', num: 1 })).rejects.toThrow(
      'Image generation failed'
    )
    expect(failing.report).toHaveBeenCalledOnce()

    const invalid = await setup(async function* () {})
    await expect(invalid.service.imagePaint({ selection, prompt: '   ', num: 1 })).rejects.toThrow()
    expect(invalid.resolve).not.toHaveBeenCalled()
  })

  it('prepares the prompt through the main prompt dependency and persists the fenced snapshot', async () => {
    const snapshot = {
      version: 1,
      soul: '',
      memories: [],
      workspaceInstructions: 'Frozen workspace fixture.',
      workspaceDirectories: [],
      capturedAt: 1700000000000,
      scope: 'chat' as const,
    }
    const provider = vi.fn(async function* () {
      yield await Promise.resolve(text('prepared reply'))
    })
    const preparePrompt = vi.fn(async (input: BasicChatPromptPreparationInput) => {
      await input.persist?.(snapshot)
      return {
        promptContextSnapshot: snapshot,
        memoryScope: { type: 'global' as const },
        memoryEnabled: true,
        instructions: 'Frozen workspace fixture.',
      }
    })
    const { service, session, store } = await setup(provider, 1, undefined, undefined, preparePrompt)
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))

    expect(preparePrompt).toHaveBeenCalledOnce()
    const input = preparePrompt.mock.calls[0][0]
    expect(input.session).toEqual({ id: session.id })
    expect(input.settings).toMatchObject(selection)
    expect(input.targetMsgIx).toBe(0)
    expect(input.messages).toHaveLength(1)
    expect(input.messages[0].role).toBe('user')
    expect(provider).toHaveBeenCalledWith(
      [
        { role: 'system', content: 'Frozen workspace fixture.' },
        { role: 'user', content: 'Hello' },
      ],
      expect.objectContaining({ sessionId: session.id })
    )
    const read = await store.read(session.id)
    expect(read?.settings.sessionPromptContextSnapshot).toEqual(snapshot)
  })

  it('reuses the persisted frozen snapshot on the next turn and fences stale settings writes', async () => {
    const snapshot = {
      version: 1,
      soul: '',
      memories: [],
      workspaceInstructions: 'Frozen workspace fixture.',
      workspaceDirectories: [],
      capturedAt: 1700000000000,
      scope: 'chat' as const,
    }
    const inputs: BasicChatPromptPreparationInput[] = []
    const preparePrompt = async (input: BasicChatPromptPreparationInput) => {
      inputs.push(input)
      await input.persist?.(snapshot)
      return {
        promptContextSnapshot: snapshot,
        memoryScope: { type: 'global' as const },
        memoryEnabled: true,
        instructions: 'Frozen workspace fixture.',
      }
    }
    const { service, session, store } = await setup(
      async function* () {
        yield await Promise.resolve(text('r'))
      },
      1,
      undefined,
      undefined,
      preparePrompt
    )
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    await service.send({ ...command(session.id), text: 'Again' })
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[1].status).toBe('completed'))

    // The second turn's preparation reads the frozen snapshot back as session
    // settings instead of recapturing persona or workspace state.
    expect(inputs).toHaveLength(2)
    expect(inputs[1].settings.sessionPromptContextSnapshot).toEqual(snapshot)
    expect(inputs[1].targetMsgIx).toBe(2)

    // Late-write fencing: a stale revision is rejected, the current one applies.
    const read = await store.read(session.id)
    expect(
      await store.updateSessionSettings(session.id, { workingDirectories: ['/tmp/one'] }, (read?.revision ?? 0) + 1000)
    ).toBe(false)
    expect(await store.updateSessionSettings(session.id, { workingDirectories: ['/tmp/one'] }, read?.revision ?? null)).toBe(
      true
    )
    const updated = await store.read(session.id)
    expect(updated?.settings.workingDirectories).toEqual(['/tmp/one'])
  })
})

function textPart(value: string) {
  return { type: 'text', text: value, stepIndex: 0 }
}

// ── Slice 7f pass 3: main-host work-mode tool loop ─────────────────

const workWorkspace = join(tmpdir(), 'lumina-work-loop-workspace')

function defaultSafetyLists(): SafetyLists {
  return {
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    protectedFolders: [],
    alwaysAskCommands: [...DEFAULT_ALWAYS_ASK_COMMANDS],
  }
}

const toolCallPart = (toolCallId: string, toolName: string, input: unknown): ModelStreamPart =>
  ({ type: 'tool-call', toolCallId, toolName, input }) as ModelStreamPart
const toolFinish = (): ModelStreamPart => ({ type: 'finish', finishReason: 'tool-calls' }) as ModelStreamPart
const toolErrorPart = (toolCallId: string, toolName: string): ModelStreamPart =>
  ({ type: 'tool-error', toolCallId, toolName, input: undefined, error: 'Invalid tool arguments' }) as ModelStreamPart

async function setupWorkMode(options: {
  script: ModelStreamPart[][]
  settings?: Record<string, unknown>
  clock?: () => number
  safety?: () => SafetyLists
  executeTool?: (input: BasicChatToolExecutionInput) => Promise<unknown>
  beforeService?: (store: BasicChatSessionRows) => import('@shared/basic-chat-runs').BasicChatStorage
  mcp?: BasicChatMcpHost
  ptc?: import('./ptc/main-ptc-host').MainPtcHost
  webTools?: import('./main-host-tool-executor').MainHostToolExecutorOptions['webTools']
  skills?: import('./main-host-tool-executor').MainHostToolExecutorOptions['skills']
  attachmentRag?: import('./main-host-tool-executor').MainHostToolExecutorOptions['attachmentRag']
  sandboxCode?: import('./main-host-tool-executor').MainHostToolExecutorOptions['sandboxCode']
  memory?: import('./basic-chat-approval').BasicChatApprovalOptions['memory']
  knowledgeBase?: import('./basic-chat-approval').BasicChatApprovalOptions['knowledgeBase']
  browser?: import('./basic-chat-approval').BasicChatApprovalOptions['browser']
  /** Gates a provider step (index) before it yields its scripted parts. */
  beforeStep?: (index: number) => Promise<void>
  /** Whether the fake model advertises vision (image parts reach the prompt). */
  vision?: boolean
  /** Global settings beyond the default run budgets (context window, auto-compaction). */
  globalSettings?: Record<string, unknown>
  /** Answers summary requests (no tools offered) with this text instead of a scripted step. */
  summaryText?: string
}) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const rawStore = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  const store = options.beforeService ? options.beforeService(rawStore) : rawStore
  const calls: ModelMessage[][] = []
  const optionsSeen: ChatStreamOptions[] = []
  const summaryCalls: ModelMessage[][] = []
  let call = 0
  const chatStream = async function* (prompt: ModelMessage[], streamOptions: ChatStreamOptions) {
    if (options.summaryText !== undefined && !streamOptions.tools) {
      summaryCalls.push(prompt)
      yield { type: 'text-delta', id: 'summary', text: options.summaryText } as ModelStreamPart
      return
    }
    calls.push(prompt)
    optionsSeen.push(streamOptions)
    const index = call
    const step = options.script[Math.min(index, options.script.length - 1)]
    call += 1
    if (options.beforeStep) await options.beforeStep(index)
    for (const part of step) yield part
  }
  const resolveProvider = vi.fn(async () => ({
    model: { chatStream, paint: async () => [], isSupportVision: () => options.vision === true },
    concurrency: 1,
  }))
  const globalSettings = { runBudgets: { approvalMinutes: 1 }, ...options.globalSettings } as unknown as Settings
  const executeTool = vi.fn(options.executeTool ?? (async () => ({ ok: true })))
  const report = vi.fn()
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    resolveProvider,
    report,
    undefined,
    undefined,
    () => globalSettings,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      readSafetyLists: options.safety ?? defaultSafetyLists,
      executeTool,
      ...(options.clock ? { now: options.clock } : {}),
      ...(options.mcp ? { mcp: options.mcp } : {}),
      ...(options.ptc ? { ptc: options.ptc } : {}),
      ...(options.webTools ? { webTools: options.webTools } : {}),
      ...(options.skills ? { skills: options.skills } : {}),
      ...(options.attachmentRag ? { attachmentRag: options.attachmentRag } : {}),
      ...(options.sandboxCode ? { sandboxCode: options.sandboxCode } : {}),
      ...(options.memory ? { memory: options.memory } : {}),
      ...(options.knowledgeBase ? { knowledgeBase: options.knowledgeBase } : {}),
      ...(options.browser ? { browser: options.browser } : {}),
    }
  )
  const session = await service.create(selection)
  await store.updateSessionSettings!(
    session.id,
    {
      agentMode: { value: 'on', locked: false, lockReason: null },
      commandApprovalMode: 'smart',
      workingDirectories: [workWorkspace],
      ...options.settings,
    },
    null
  )
  return { service, session, store: rawStore, calls, optionsSeen, executeTool, resolveProvider, report, summaryCalls }
}

describe('main-host memory tools and chat-mode toolset (Slice 7l.2)', () => {
  function memorySeam() {
    const port = {
      addMemoryForScope: vi.fn(async (_scope: unknown, content: string) => ({
        ok: true as const,
        entry: { id: 'm1', content, createdAt: 1 },
      })),
      deleteMemoryForScope: vi.fn(async () => true),
    }
    const memory = vi.fn(async () =>
      createMemoryTools({ memory: port as unknown as Parameters<typeof createMemoryTools>[0]['memory'] })
    )
    return { port, memory }
  }
  const chatMode = { agentMode: { value: 'off', locked: false, lockReason: null } }
  const webTools = (() => ({ managedPageFetch: false })) as unknown as NonNullable<
    import('./main-host-tool-executor').MainHostToolExecutorOptions['webTools']
  >

  it('offers memory and web tools in chat mode, and no file or command tools', async () => {
    const { memory } = memorySeam()
    const { service, session, optionsSeen } = await setupWorkMode({
      settings: chatMode,
      memory,
      webTools,
      script: [[text('Hi.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const names = Object.keys(optionsSeen[0].tools ?? {}).sort()
    expect(names).toEqual(expect.arrayContaining(['delete_memory', 'parse_link', 'save_memory', 'web_search']))
    expect(names).not.toContain('read_file')
    expect(names).not.toContain('run_command')
    expect(optionsSeen[0]).toMatchObject({ agentMode: false })
  })

  it('gives chat mode no tools when memory and web search are unavailable', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({
      settings: chatMode,
      memory: async () => undefined,
      script: [[text('Hi.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(optionsSeen[0].tools).toBeUndefined()
  })

  it('runs save_memory in main against the memory store and continues the turn', async () => {
    const { port, memory } = memorySeam()
    const { service, session, executeTool, store } = await setupWorkMode({
      settings: { commandApprovalMode: 'full_access' },
      memory,
      script: [
        [toolCallPart('call-1', 'save_memory', { content: 'Prefers tabs' }), toolFinish()],
        [text('Saved.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(port.addMemoryForScope).toHaveBeenCalledWith({ type: 'global' }, 'Prefers tabs')
    expect(executeTool).not.toHaveBeenCalled()
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' })])
    )
  })

  it('runs save_memory in chat mode too', async () => {
    const { port, memory } = memorySeam()
    const { service, session } = await setupWorkMode({
      settings: { ...chatMode, commandApprovalMode: 'full_access' },
      memory,
      script: [
        [toolCallPart('call-1', 'save_memory', { content: 'Lives in Indiana' }), toolFinish()],
        [text('Noted.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(port.addMemoryForScope).toHaveBeenCalledWith({ type: 'global' }, 'Lives in Indiana')
  })
})

describe('main-host mid-run compaction', () => {
  it('compacts a long tool loop mid-run on a single-slot provider and keeps going', async () => {
    const steps = 8
    const script: ModelStreamPart[][] = [
      ...Array.from({ length: steps }, (_unused, index) => [
        toolCallPart(`call-${index}`, 'read_file', { file_path: `part-${index}.txt` }),
        toolFinish(),
      ]),
      [text('All parts read.')],
    ]
    const { service, session, store, calls, summaryCalls } = await setupWorkMode({
      settings: { commandApprovalMode: 'full_access' },
      // Each tool result is large, so the transcript crosses 40% of an 8K window after a few steps.
      executeTool: async () => ({ content: 'lorem ipsum dolor sit amet '.repeat(120) }),
      globalSettings: {
        autoCompaction: true,
        compactionThreshold: 0.4,
        language: 'en',
        defaultChatModel: selection,
        providers: { [selection.provider]: { models: [{ modelId: selection.modelId, contextWindow: 8000 }] } },
      },
      summaryText: 'Summary of the earlier parts.',
      script,
    })
    await service.send(command(session.id))
    // The resolver reports concurrency 1: a summary that queued for a second slot would never run.
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'), {
      timeout: 15_000,
    })
    expect(summaryCalls.length).toBeGreaterThan(0)
    expect(calls).toHaveLength(steps + 1)
    // After compaction the request carries the summary in place of the earliest tool rounds.
    const last = JSON.stringify(calls[calls.length - 1])
    expect(last).toContain('Summary of the earlier parts.')
    expect(last).not.toContain('part-0.txt')
    expect(last).toContain(`part-${steps - 1}.txt`)
    // The generating reply was split at the compaction point and the run finished below it.
    const read = await store.read(session.id)
    expect(read?.messages.some((message) => message.finishReason === 'compacted')).toBe(true)
    expect(read?.session.runs[0].reply.generating).toBe(false)
  }, 30_000)
})

describe('main-host tool-loop steering', () => {
  it('injects a steered message at the next step boundary and continues below it', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, session, store, calls } = await setupWorkMode({
      settings: { commandApprovalMode: 'full_access' },
      beforeStep: async (index) => {
        if (index === 0) await held
      },
      script: [
        [toolCallPart('call-1', 'read_file', { file_path: 'note.txt' }), toolFinish()],
        [text('Done.')],
      ],
    })
    const first = await service.send(command(session.id))
    if (!('user' in first)) throw new Error('Expected admission')
    const steerId = randomUUID()
    await expect(service.send({ sessionId: session.id, commandId: steerId, text: 'Use the other file' })).resolves.toEqual({
      status: 'queued',
      entryId: steerId,
    })
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerId })).resolves.toBe(true)
    release()
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(calls).toHaveLength(2)
    const lastPrompt = calls[1]
    const lastUser = lastPrompt[lastPrompt.length - 1]
    expect(lastUser).toMatchObject({ role: 'user' })
    expect(JSON.stringify(lastUser)).toContain('Use the other file')
    // The tool step stays above the steered message; the continuation answers below it.
    const read = await store.read(session.id)
    const transcript = read?.messages.filter((m) => m.role !== 'system') ?? []
    expect(transcript.map((m) => [m.role, m.steered === true])).toEqual([
      ['user', false],
      ['assistant', false],
      ['user', true],
      ['assistant', false],
    ])
    expect(transcript[1]).toMatchObject({ finishReason: 'steered', generating: false })
    expect(transcript[1].contentParts.some((part) => part.type === 'tool-call')).toBe(true)
    expect(await store.readQueuedRequests(session.id)).toEqual([])
  })
})

describe('main-host browser tool (7i)', () => {
  const chatMode = { agentMode: { value: 'off', locked: false, lockReason: null } }
  beforeEach(() => {
    vi.stubEnv('VITE_RUN_HISTORY', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  function browserSeam() {
    const request = vi.fn(async (call: { kind: string }) =>
      call.kind === 'run'
        ? { url: 'https://example.com/', title: 'Example', page: 't1.1', run: { operationId: 'op_1', status: 'completed', value: '"ok"' } }
        : { url: 'https://example.com/', title: 'Example', page: 't1.1', content: 'Repair status: shipped' }
    )
    const endRun = vi.fn()
    const browser = {
      sessionId: 's',
      request,
      getTabs: async () => ({ tabs: [{ id: 't1', url: 'https://example.com/', title: 'Example', loading: false }] }),
      endRun,
    } as unknown as import('./built-in-browser').MainHostBrowser
    return { request, endRun, browser: () => browser }
  }

  it('reads a page in chat mode, keeps the formatted text and releases the run', async () => {
    const { request, endRun, browser } = browserSeam()
    const { service, session, store, optionsSeen } = await setupWorkMode({
      settings: chatMode,
      browser,
      script: [
        [toolCallPart('call-1', 'browser', { command: 'read', url: 'https://example.com/' }), toolFinish()],
        [text('Shipped.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toContain('browser')
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'read', url: 'https://example.com/' }), expect.anything())
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find((p) => p.type === 'tool-call' && p.toolCallId === 'call-1') as
      | { state?: string; modelOutputText?: string }
      | undefined
    expect(part?.state).toBe('result')
    expect(part?.modelOutputText).toContain('Repair status: shipped')
    expect(endRun).toHaveBeenCalled()
  })

  it('asks before running a browser script outside Full Access', async () => {
    const { request, browser } = browserSeam()
    const { service, session } = await setupWorkMode({
      settings: chatMode,
      browser,
      script: [[toolCallPart('call-1', 'browser', { command: 'run', page: 't1.1', code: 'return 1' }), toolFinish()]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('waiting'))
    expect(request).not.toHaveBeenCalled()
  })

  it('runs a browser script directly in Full Access', async () => {
    const { request, browser } = browserSeam()
    const { service, session } = await setupWorkMode({
      settings: { ...chatMode, commandApprovalMode: 'full_access' },
      browser,
      script: [
        [toolCallPart('call-1', 'browser', { command: 'run', page: 't1.1', code: 'return 1' }), toolFinish()],
        [text('Done.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'run', page: 't1.1', code: 'return 1' }), expect.anything())
  })
})

describe('main-host knowledge_base tool', () => {
  const chatMode = { agentMode: { value: 'off', locked: false, lockReason: null } }
  function knowledgeBaseSeam() {
    const port = {
      search: vi.fn(async () => [{ fileId: 7, filename: 'guide.md', chunkIndex: 0, score: 0.9, text: 'Use tabs.' }]),
      getFilesMeta: vi.fn(async () => [{ id: 7, filename: 'guide.md', status: 'done', chunkCount: 1, totalChunks: 1 }]),
      readFileChunks: vi.fn(async () => []),
      listFilesPaginated: vi.fn(async () => [{ id: 7, filename: 'guide.md', status: 'done', chunk_count: 1 }]),
    }
    const knowledgeBase = vi.fn(async (sessionId: string) =>
      sessionId ? createKnowledgeBaseToolSet(port, 3, 'Docs') : undefined
    )
    return { port, knowledgeBase }
  }

  it('offers knowledge_base in chat mode when the chat has one attached', async () => {
    const { knowledgeBase } = knowledgeBaseSeam()
    const { service, session, optionsSeen } = await setupWorkMode({
      settings: chatMode,
      knowledgeBase,
      script: [[text('Hi.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toContain('knowledge_base')
    expect(knowledgeBase).toHaveBeenCalledWith(session.id)
  })

  it('runs a knowledge_base search in main, keeps the formatted text and taints the run', async () => {
    const { port, knowledgeBase } = knowledgeBaseSeam()
    const { service, session, executeTool, store } = await setupWorkMode({
      settings: { ...chatMode, commandApprovalMode: 'full_access' },
      knowledgeBase,
      script: [
        [toolCallPart('call-1', 'knowledge_base', { command: 'search', query: 'indentation' }), toolFinish()],
        [text('Tabs.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(port.search).toHaveBeenCalledWith(3, 'indentation')
    expect(executeTool).not.toHaveBeenCalled()
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find((p) => p.type === 'tool-call' && p.toolCallId === 'call-1') as
      | { state?: string; modelOutputText?: string }
      | undefined
    expect(part?.state).toBe('result')
    expect(part?.modelOutputText).toContain('Source: guide.md')
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })
})

describe('main-host work-mode tool loop', () => {
  it('executes an auto-approved tool call, appends the result and continues to the next provider step', async () => {
    const { service, session, store, calls, optionsSeen, executeTool } = await setupWorkMode({
      script: [
        [text('Reading.'), toolCallPart('call-1', 'read_file', { file_path: 'note.txt' }), toolFinish()],
        [text('All done.')],
      ],
    })
    const result = await service.send(command(session.id))
    if (!('user' in result)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: session.id,
        toolCallId: 'call-1',
        toolName: 'read_file',
        args: { file_path: 'note.txt' },
        workingDirectory: workWorkspace,
        workingDirectories: [workWorkspace],
        approvalMode: 'smart',
      })
    )
    expect(calls).toHaveLength(2)
    expect(optionsSeen[0]).toMatchObject({ agentMode: true, maxSteps: 1 })
    expect(Object.keys(optionsSeen[0].tools ?? {}).sort()).toEqual([
      'edit_file',
      'list_files',
      'read_file',
      'run_command',
      'search_files',
      'write_file',
    ])
    const secondPrompt = calls[1]
    expect(secondPrompt).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: 'Reading.' }),
            expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file' }),
          ]),
        }),
        expect.objectContaining({
          role: 'tool',
          content: [
            expect.objectContaining({
              type: 'tool-result',
              toolCallId: 'call-1',
              output: { type: 'json', value: { ok: true } },
            }),
          ],
        }),
      ])
    )
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === result.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: 'All done.' }),
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result', result: { ok: true } }),
      ])
    )
  })

  it('rejects invalid arguments without executing and lets the turn continue', async () => {
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'read_file', { file_path: 'note.txt', unexpected: true }), toolFinish()],
        [text('Recovered.')],
      ],
    })
    const result = await service.send(command(session.id))
    if (!('user' in result)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(calls).toHaveLength(2)
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === result.reply.id)
    const part = reply?.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1'
    )
    expect(part).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Invalid tool arguments') } })
  })

  it.each([
    ['Get-Content note.txt', 'smart', 'allowed'],
    ['pnpm exec vitest run a.test.ts', 'smart', 'allowed'],
    ['pnpm exec vitest run a.test.ts', 'always_ask', 'allowed'],
    ['git commit -m x', 'smart', 'approval-required'],
    ['pnpm build', 'smart', 'approval-required'],
    ['pnpm test', 'smart', 'approval-required'],
    ['git commit -m x', 'always_ask', 'approval-required'],
    ['git commit -m x', 'full_access', 'allowed'],
    ['pnpm build', 'full_access', 'allowed'],
    ['pnpm test', 'full_access', 'allowed'],
  ] as const)('routes %s in %s to %s', async (commandText, mode, expected) => {
    const { service, session, store, executeTool } = await setupWorkMode({
      settings: { commandApprovalMode: mode },
      script: [
        [toolCallPart('call-1', 'run_command', { command: commandText }), toolFinish()],
        [text('Done.')],
      ],
    })
    await service.send(command(session.id))
    if (expected === 'allowed') {
      await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
      expect(executeTool).toHaveBeenCalledOnce()
      expect(await store.readApprovalRequests!(session.id)).toEqual([])
    } else {
      await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
      expect(executeTool).not.toHaveBeenCalled()
      const request = (await store.readApprovalRequests!(session.id))[0]
      expect(request).toMatchObject({
        toolName: 'run_command',
        status: 'pending',
        policy: { approvalMode: mode },
        uiPayload: { type: 'user_exec_approval', command: commandText },
      })
      const read = await store.read(session.id)
      const reply = read?.messages.find((message) => message.basicChatRun)
      expect(reply).toMatchObject({ generating: false, finishReason: 'tool-call-paused' })
      expect(reply?.basicChatRun?.status).toBe('waiting')
    }
  })

  it('approving pauses once, executes the call once and resumes the provider turn', async () => {
    const executed: BasicChatToolExecutionInput[] = []
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      executeTool: async (input) => {
        executed.push(input)
        return { success: true, exitCode: 0, stdout: 'ok', stderr: '' }
      },
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Commit finished.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    expect(executeTool).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executed[0]).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'run_command',
      args: { command: 'git commit -m x' },
      workingDirectories: [workWorkspace],
      approvalMode: 'smart',
      uiPayload: request.uiPayload,
    })
    // The answer settles before the resumed provider turn; wait for the turn.
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(reply).toMatchObject({ generating: false, basicChatRun: { status: 'completed' } })
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' }),
        expect.objectContaining({ type: 'text', text: 'Commit finished.' }),
      ])
    )
    // A second answer conflicts and never executes again.
    const second = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-b',
    })
    expect(second.status).toBe('conflict')
    expect(executeTool).toHaveBeenCalledOnce()
  })

  it('settles the answer before the resumed provider turn completes', async () => {
    let releaseTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Commit finished.')],
      ],
      beforeStep: async (index) => {
        if (index === 1) await turnGate
      },
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'http-token',
    })
    // The answer command returned while the resumed provider turn is still gated.
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(answer.request).toMatchObject({ answeredBy: 'http-token', execution: { outcome: 'completed' } })
    expect(calls).toHaveLength(1)
    expect((await service.read(session.id))?.runs[0].status).not.toBe('completed')
    releaseTurn()
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(calls).toHaveLength(2)
  })

  it('carries an image payload onto the user message and the vision prompt', async () => {
    const png = 'iVBORw0KGgoBAgMEBQY='
    const { service, session, store, calls } = await setupWorkMode({
      script: [[text('It is a pixel.')]],
      vision: true,
    })
    const result = await service.send({
      ...command(session.id),
      text: 'What is this?',
      image: { data: png, mime: 'image/png' },
    })
    if (!('user' in result)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const read = await store.read(session.id)
    const user = read?.messages.find((message) => message.id === result.user.id)
    expect(user?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'image', storageKey: `data:image/png;base64,${png}` }),
      ])
    )
    expect(calls[0].find((message) => message.role === 'user')).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image', image: png, mediaType: 'image/png' },
      ],
    })
  })

  it('flags a voice send and appends the spoken-answer reminder to the prompt', async () => {
    const { service, session, store, calls } = await setupWorkMode({ script: [[text('Spoken reply.')]] })
    const result = await service.send({ ...command(session.id), text: 'what time is it', voice: true })
    if (!('user' in result)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const read = await store.read(session.id)
    expect(read?.messages.find((message) => message.id === result.user.id)?.voiceInput).toBe(true)
    expect(calls[0].at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('This message was spoken'),
    })
  })

  it('rejects an image payload whose bytes do not match the mime type', async () => {
    const { service, session } = await setupWorkMode({ script: [[text('x')]] })
    await expect(
      service.send({
        ...command(session.id),
        text: 'x',
        image: { data: 'QUJDREVGQUJDREVG', mime: 'image/png' },
      })
    ).rejects.toThrow()
  })

  it('queues image/voice sends durably and delivers them with the payload after resolution', async () => {
    const png = 'iVBORw0KGgoBAgMEBQY='
    const { service, session, store } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('First done.')],
        [text('Second done.')],
      ],
      vision: true,
    })
    const first = await service.send(command(session.id))
    if (!('user' in first)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    const queuedCommandId = '11111111-1111-4111-8111-111111111111'
    const queued = await service.send({
      sessionId: session.id,
      commandId: queuedCommandId,
      text: 'What is this?',
      voice: true,
      image: { data: png, mime: 'image/png' },
    })
    expect(queued).toMatchObject({ status: 'queued', entryId: queuedCommandId })
    expect((await store.readQueuedRequests(session.id))[0]).toMatchObject({
      kind: 'message',
      text: 'What is this?',
      voice: true,
      image: { data: png, mime: 'image/png' },
    })
    await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs).toHaveLength(2))
    await vi.waitFor(async () =>
      expect((await service.read(session.id))?.runs.every((run) => run.status === 'completed')).toBe(true)
    )
    const read = await store.read(session.id)
    const delivered = read?.messages.find((message) => message.role === 'user' && message.voiceInput === true)
    expect(delivered?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'image', storageKey: `data:image/png;base64,${png}` }),
      ])
    )
  })

  it('denial refuses the whole paused batch, executes nothing and resumes the turn', async () => {
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      script: [
        [
          toolCallPart('call-1', 'run_command', { command: 'git commit -m a' }),
          toolCallPart('call-2', 'run_command', { command: 'git commit -m b' }),
          toolFinish(),
        ],
        [text('Understood.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(2))
    const [first, second] = await store.readApprovalRequests!(session.id)
    const denied = await service.answerApproval({
      sessionId: session.id,
      requestId: first.requestId,
      decision: 'deny',
      clientId: 'client-a',
    })
    expect(denied.status).toBe('denied')
    expect(executeTool).not.toHaveBeenCalled()
    let read = await store.read(session.id)
    let reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(
      reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-2')
    ).toMatchObject({ state: 'error' })
    // The batch-wide refusal already resolved the second paused part and its request.
    const secondAnswer = await service.answerApproval({
      sessionId: session.id,
      requestId: second.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(secondAnswer).toMatchObject({ status: 'conflict', request: { status: 'denied' } })
    expect(executeTool).not.toHaveBeenCalled()
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    read = await store.read(session.id)
    reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'error' }),
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-2', state: 'error' }),
        expect.objectContaining({ type: 'text', text: 'Understood.' }),
      ])
    )
  })

  it('expiry leaves the side effect absent and the provider is not resumed on a stale answer', async () => {
    let clock = 1_000_000
    const marker = vi.fn()
    const { service, session, store, executeTool } = await setupWorkMode({
      clock: () => clock,
      executeTool: async () => {
        marker()
        return { success: true }
      },
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Done.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    clock = request.expiresAt + 1
    const listed = await service.readApprovals({ sessionId: session.id })
    expect(listed[0]).toMatchObject({ status: 'expired', resolvedAt: clock })
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('conflict')
    expect(executeTool).not.toHaveBeenCalled()
    expect(marker).not.toHaveBeenCalled()
  })

  it('defers queued messages while an approval is pending and delivers after resolution', async () => {
    const { service, session, store, calls } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('First done.')],
        [text('Second reply.')],
      ],
    })
    const first = await service.send(command(session.id))
    if (!('user' in first)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    const queued = await service.send({ ...command(session.id), text: 'Next' })
    expect(queued).toMatchObject({ status: 'queued' })
    // Nothing was admitted into the paused turn.
    expect((await store.read(session.id))?.session.runs).toHaveLength(1)
    await service.answerApproval({ sessionId: session.id, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs).toHaveLength(2))
    await vi.waitFor(async () => {
      const runs = (await service.read(session.id))?.runs ?? []
      expect(runs.every((run) => run.status === 'completed')).toBe(true)
    })
    expect(calls).toHaveLength(3)
  })

  it('denies unverifiable tools for unattended runs without creating a request', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      settings: { executorJudge: { mode: 'autonomous' } },
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'Remove-Item file.txt' }), toolFinish()],
        [text('Denied.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find((candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1')
    expect(part).toMatchObject({
      state: 'error',
      result: { success: false, stderr: expect.stringContaining('unavailable to unattended runs') },
    })
  })

  it('stops with a visible error after the tool-step cap', async () => {
    const script: ModelStreamPart[][] = Array.from({ length: 501 }, (_unused, index) => [
      toolCallPart(`call-${index}`, 'read_file', { file_path: 'note.txt' }),
      toolFinish(),
    ])
    const { service, session, executeTool } = await setupWorkMode({ script })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'), { timeout: 30000 })
    const reply = (await service.read(session.id))?.runs[0].reply
    expect(reply?.error).toContain('Stopped after 500 tool steps')
    expect(executeTool).toHaveBeenCalledTimes(500)
    // 500 real loop steps (each with a mid-run compaction pressure check) take longer than the 10s default.
  }, 60_000)

  it('recovers a tool-error step without a tool-call and feeds the error back to the model', async () => {
    const { service, session, calls, executeTool } = await setupWorkMode({
      script: [[toolErrorPart('call-1', 'read_file')], [text('Recovered.')]],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          content: [
            expect.objectContaining({ type: 'tool-result', toolCallId: 'call-1', toolName: 'read_file' }),
          ],
        }),
      ])
    )
    const read = await service.read(session.id)
    const reply = read?.runs[0].reply
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'error' }),
        expect.objectContaining({ type: 'text', text: 'Recovered.' }),
      ])
    )
  })

  it('fails after four consecutive tool-error steps', async () => {
    const { service, session } = await setupWorkMode({
      script: [
        [toolErrorPart('call-1', 'read_file')],
        [toolErrorPart('call-2', 'read_file')],
        [toolErrorPart('call-3', 'read_file')],
        [toolErrorPart('call-4', 'read_file')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
    const reply = (await service.read(session.id))?.runs[0].reply
    expect(reply?.error).toContain('invalid tool calls')
  })

  it('re-prompts once when a tool-calls finish carries no call and fails after four in a row', async () => {
    const single = await setupWorkMode({
      script: [[text('Hmm.'), toolFinish()], [text('Done.')]],
    })
    const first = await single.service.send(command(single.session.id))
    if (!('user' in first)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await single.service.read(single.session.id))?.runs[0].status).toBe('completed'))
    expect(single.calls).toHaveLength(2)
    const firstRead = await single.service.read(single.session.id)
    expect(firstRead?.runs[0].reply.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Done.' })])
    )

    const repeated = await setupWorkMode({
      script: [[text('Hmm.'), toolFinish()], [text('Hmm.'), toolFinish()], [text('Hmm.'), toolFinish()], [text('Hmm.'), toolFinish()]],
    })
    await repeated.service.send(command(repeated.session.id))
    await vi.waitFor(async () => expect((await repeated.service.read(repeated.session.id))?.runs[0].status).toBe('failed'))
    const repeatedReply = (await repeated.service.read(repeated.session.id))?.runs[0].reply
    expect(repeatedReply?.error).toContain('tool call that never arrived')
  })

  it('watchdog fails a step that sends no first chunk and aborts its request', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const silent: AsyncIterable<string> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }
      const reading = (async () => {
        for await (const _ of watchStepStream(silent, controller)) {
          // no chunks
        }
      })()
      const outcome = reading.then(
        () => 'done',
        (error: Error) => error.message
      )
      await vi.advanceTimersByTimeAsync(89_000)
      expect(controller.signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await outcome).toBe('no first chunk')
      expect(controller.signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('watchdog fails a stream that goes idle after its first chunk', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      let calls = 0
      const stalls: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: () => (calls++ === 0 ? Promise.resolve({ value: 'a', done: false }) : new Promise(() => {})),
        }),
      }
      const seen: string[] = []
      const outcome = (async () => {
        for await (const chunk of watchStepStream(stalls, controller)) seen.push(chunk)
      })().then(
        () => 'done',
        (error: Error) => error.message
      )
      await vi.advanceTimersByTimeAsync(61_000)
      expect(await outcome).toBe('stream went idle')
      expect(seen).toEqual(['a'])
    } finally {
      vi.useRealTimers()
    }
  })

  describe('crash safety: intent, effect and result', () => {
    function crashStore(
      base: BasicChatSessionRows,
      hooks: {
        updateMessage?: (
          args: Parameters<NonNullable<import('@shared/basic-chat-runs').BasicChatStorage['updateMessage']>>,
          run: BasicChatSessionRows['updateMessage']
        ) => Promise<void>
        checkpoint?: (
          args: Parameters<BasicChatSessionRows['checkpoint']>,
          run: BasicChatSessionRows['checkpoint']
        ) => Promise<void>
      }
    ): import('@shared/basic-chat-runs').BasicChatStorage {
      return new Proxy(base, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver)
          if (property === 'updateMessage' && hooks.updateMessage) {
            return (...args: Parameters<NonNullable<import('@shared/basic-chat-runs').BasicChatStorage['updateMessage']>>) =>
              hooks.updateMessage!(args, target.updateMessage!.bind(target) as never)
          }
          if (property === 'checkpoint' && hooks.checkpoint) {
            return (...args: Parameters<BasicChatSessionRows['checkpoint']>) => hooks.checkpoint!(args, target.checkpoint.bind(target))
          }
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }

    it('cuts at intent: the call is never executed and recovery records an unknown outcome', async () => {
      const { service, session, store, executeTool } = await setupWorkMode({
        beforeService: (base) =>
          crashStore(base, {
            updateMessage: async (args, run) => {
              const write = args[2]
              let intent = false
              await run(args[0], args[1], (current) => {
                const next = write(current)
                intent = next.contentParts.some(
                  (part) => part.type === 'tool-call' && part.state === 'call' && part.args !== undefined
                )
                return next
              })
              if (intent) throw new Error('simulated crash after intent')
            },
          }),
        script: [
          [toolCallPart('call-1', 'run_command', { command: 'Get-Content note.txt' }), toolFinish()],
          [text('Done.')],
        ],
      })
      const sent = await service.send(command(session.id))
      if (!('user' in sent)) throw new Error('Expected admission')
      await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
      expect(executeTool).not.toHaveBeenCalled()
      // Restart: recovery projects outcome unknown and never executes the call.
      await store.recover()
      const restarted = new BasicChatRunService(
        store,
        new InferenceScheduler(),
        vi.fn(async () => ({ model: { chatStream: async function* () {}, paint: async () => [] }, concurrency: 1 })),
        vi.fn(),
        undefined,
        undefined,
        () => ({ runBudgets: { approvalMinutes: 1 } }) as unknown as Settings,
        undefined,
        undefined,
        undefined,
        undefined,
        { readSafetyLists: defaultSafetyLists, executeTool }
      )
      await restarted.recoverQueuedWork()
      expect(executeTool).not.toHaveBeenCalled()
      const read = await service.read(session.id)
      const reply = read?.runs.find((run) => run.id === sent.id)?.reply
      expect(
        reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')
      ).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Outcome unknown') } })
    })

    it('cuts at effect: the call ran, the result was not persisted, and restart never re-runs it', async () => {
      let ran = 0
      const { service, session, store, executeTool } = await setupWorkMode({
        executeTool: async () => {
          ran += 1
          return { ok: true }
        },
        beforeService: (base) =>
          crashStore(base, {
            updateMessage: async (args, run) => {
              const write = args[2]
              let resultWrite = false
              await run(args[0], args[1], (current) => {
                const next = write(current)
                resultWrite = next.contentParts.some(
                  (part) => part.type === 'tool-call' && part.state === 'result' && part.result !== undefined
                )
                return next
              })
              if (resultWrite) throw new Error('simulated crash before result persisted')
            },
          }),
        script: [
          [toolCallPart('call-1', 'run_command', { command: 'Get-Content note.txt' }), toolFinish()],
          [text('Done.')],
        ],
      })
      const sent = await service.send(command(session.id))
      if (!('user' in sent)) throw new Error('Expected admission')
      await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
      expect(ran).toBe(1)
      await store.recover()
      const restarted = new BasicChatRunService(
        store,
        new InferenceScheduler(),
        vi.fn(async () => ({ model: { chatStream: async function* () {}, paint: async () => [] }, concurrency: 1 })),
        vi.fn(),
        undefined,
        undefined,
        () => ({ runBudgets: { approvalMinutes: 1 } }) as unknown as Settings,
        undefined,
        undefined,
        undefined,
        undefined,
        { readSafetyLists: defaultSafetyLists, executeTool }
      )
      await restarted.recoverQueuedWork()
      expect(executeTool).toHaveBeenCalledOnce()
      expect(ran).toBe(1)
      const read = await service.read(session.id)
      const reply = read?.runs.find((run) => run.id === sent.id)?.reply
      expect(
        reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')
      ).toMatchObject({ state: 'error', result: { error: expect.stringContaining('Outcome unknown') } })
    })

    it('cuts at result: a persisted result survives restart and the call never repeats', async () => {
      let crashed = false
      const { service, session, store, executeTool } = await setupWorkMode({
        beforeService: (base) =>
          crashStore(base, {
            checkpoint: async (args, run) => {
              // Crash once the tool result has already landed; streaming
              // checkpoints before that pass through normally.
              const landed =
                !crashed &&
                args[1].reply.contentParts.some(
                  (part) => part.type === 'tool-call' && part.state === 'result'
                )
              await run(...args)
              if (landed) {
                crashed = true
                throw new Error('simulated crash after result persisted')
              }
            },
          }),
        script: [
          [toolCallPart('call-1', 'run_command', { command: 'Get-Content note.txt' }), toolFinish()],
          [text('Done.')],
        ],
      })
      const sent = await service.send(command(session.id))
      if (!('user' in sent)) throw new Error('Expected admission')
      await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
      await vi.waitFor(async () => {
        const read = await service.read(session.id)
        const reply = read?.runs.find((run) => run.id === sent.id)?.reply
        expect(
          reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')
        ).toMatchObject({ state: 'result', result: { ok: true } })
      })
      await store.recover()
      const restarted = new BasicChatRunService(
        store,
        new InferenceScheduler(),
        vi.fn(async () => ({ model: { chatStream: async function* () {}, paint: async () => [] }, concurrency: 1 })),
        vi.fn(),
        undefined,
        undefined,
        () => ({ runBudgets: { approvalMinutes: 1 } }) as unknown as Settings,
        undefined,
        undefined,
        undefined,
        undefined,
        { readSafetyLists: defaultSafetyLists, executeTool }
      )
      await restarted.recoverQueuedWork()
      expect(executeTool).toHaveBeenCalledOnce()
      const read = await service.read(session.id)
      const reply = read?.runs.find((run) => run.id === sent.id)?.reply
      expect(
        reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')
      ).toMatchObject({ state: 'result', result: { ok: true } })
    })
  })
})

describe('approval resume hardening', () => {
  it('keeps a message queued during approval execution behind the resumed turn', async () => {
    const executing = gate()
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      executeTool: async () => {
        await executing.promise
        return { success: true, exitCode: 0, stdout: 'ok', stderr: '' }
      },
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Resumed reply.')],
        [text('Second reply.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    const answering = service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalledOnce())
    const queued = await service.send({ ...command(session.id), text: 'Next message' })
    expect(queued).toMatchObject({ status: 'queued' })
    executing.resolve()
    expect((await answering).status).toBe('approved')
    await vi.waitFor(async () => {
      const runs = (await service.read(session.id))?.runs ?? []
      expect(runs).toHaveLength(2)
      expect(runs.every((run) => run.status === 'completed')).toBe(true)
    })
    const runs = (await service.read(session.id))?.runs ?? []
    const replyText = (run: (typeof runs)[number]) =>
      run.reply.contentParts.filter((part) => part.type === 'text').map((part) => part.text).join('')
    expect(replyText(runs[0])).toContain('Resumed reply.')
    expect(replyText(runs[1])).toContain('Second reply.')
    expect(calls).toHaveLength(3)
    // The resumed prompt (with the tool result) is the first after the answer, not the new message.
    expect(calls[1]).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool' })]))
  })

  it('resumes once when two paused calls of one batch are answered concurrently', async () => {
    const { service, session, store, calls } = await setupWorkMode({
      executeTool: async () => ({ success: true, exitCode: 0, stdout: 'ok', stderr: '' }),
      script: [
        [
          toolCallPart('call-1', 'run_command', { command: 'git commit -m a' }),
          toolCallPart('call-2', 'run_command', { command: 'git commit -m b' }),
          toolFinish(),
        ],
        [text('Done.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(2))
    const requests = await store.readApprovalRequests!(session.id)
    const answers = await Promise.all(
      requests.map((request) =>
        service.answerApproval({ sessionId: session.id, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
      )
    )
    expect(answers.map((answer) => answer.status)).toEqual(['approved', 'approved'])
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    expect(calls).toHaveLength(2)
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts.filter((part) => part.type === 'text')).toEqual([
      expect.objectContaining({ text: 'Done.' }),
    ])
    expect(reply?.generating).toBe(false)
  })

  it('projects a visible error and reports it when the resumed turn cannot start', async () => {
    const { service, session, store, resolveProvider, report } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Done.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    resolveProvider.mockRejectedValueOnce(new Error('Model unavailable'))
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    await vi.waitFor(async () => {
      const reply = (await service.read(session.id))?.runs.find((run) => run.id === sent.id)?.reply
      expect(reply?.error).toBe('The reply could not be resumed. Send a message to continue.')
      expect(reply?.generating).toBe(false)
      expect(reply?.basicChatRun?.status).toBe('failed')
    })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'Model unavailable' }))
  })

  it('projects a visible error when the only paused part has no pending approval left', async () => {
    const { service, session, store, report } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'run_command', { command: 'git commit -m x' }), toolFinish()],
        [text('Done.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    // An orphan paused part with no durable request must not turn into a silent wait.
    await store.updateMessage!(session.id, sent.reply.id, (current) => ({
      ...current!,
      contentParts: [
        ...current!.contentParts,
        { type: 'tool-call', state: 'paused', toolCallId: 'ghost', toolName: 'run_command', args: {}, stepIndex: 9 } as never,
      ],
    }))
    const request = (await store.readApprovalRequests!(session.id))[0]
    await service.answerApproval({ sessionId: session.id, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    await vi.waitFor(async () => {
      const reply = (await service.read(session.id))?.runs.find((run) => run.id === sent.id)?.reply
      expect(reply?.error).toBe('The paused tool call has no pending approval. Send a message to continue.')
      expect(reply?.generating).toBe(false)
      expect(reply?.basicChatRun?.status).toBe('failed')
    })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'The paused tool call has no pending approval.' }))
  })
})

describe('visible model ending states', () => {
  it('shows a visible error when the step after a tool result hits the output limit', async () => {
    const { service, session, store, report } = await setupWorkMode({
      script: [
        [toolCallPart('call-1', 'read_file', { file_path: 'note.txt' }), toolFinish()],
        [text('partial'), { type: 'finish', finishReason: 'length' } as ModelStreamPart],
      ],
    })
    // The tool step is allowed in work mode without an approval request.
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
    const reply = (await service.read(session.id))?.runs[0].reply
    expect(reply?.error).toBe('Response hit the output limit.')
    expect(reply?.generating).toBe(false)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'Response hit the output limit.' }))
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
  })

  it('shows a visible error when the provider reports a failed turn', async () => {
    const { service, session, report } = await setupWorkMode({
      script: [[{ type: 'finish', finishReason: 'error' } as ModelStreamPart]],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
    const reply = (await service.read(session.id))?.runs[0].reply
    expect(reply?.error).toBe('Provider reported a failed response.')
    expect(reply?.generating).toBe(false)
    expect(report).toHaveBeenCalled()
  })

  it('shows a visible error when the model ends with empty text and no tool call', async () => {
    const { service, session, report } = await setupWorkMode({
      script: [[text('   '), { type: 'finish', finishReason: 'stop' } as ModelStreamPart]],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('failed'))
    const reply = (await service.read(session.id))?.runs[0].reply
    expect(reply?.error).toBe('The model returned an empty response.')
    expect(reply?.generating).toBe(false)
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'The model returned an empty response.' }))
  })
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

// ── Slice 7g pass 3: MCP tools in the main-host loop ──────────────

const mcpLoopToolName = 'mcp__fixture__echo'

function createLoopMcpHost(options: { running?: boolean; revision?: string } = {}) {
  const state = { running: options.running ?? true, revision: options.revision ?? 'rev-1' }
  const host: BasicChatMcpHost = {
    getAvailableTools: () =>
      ({
        [mcpLoopToolName]: {
          description: 'Echo the supplied text',
          inputSchema: { validate: async (value: unknown) => ({ success: true, value }) },
        },
      }) as never,
    describeTool: (name) =>
      state.running && name === mcpLoopToolName
        ? {
            serverId: 'fixture',
            serverName: 'Fixture',
            toolName: 'echo',
            configRevision: state.revision,
            running: true,
          }
        : undefined,
    serverState: (serverId) =>
      serverId === 'fixture' ? { configRevision: state.revision, running: state.running } : undefined,
  }
  return { host, state }
}

describe('main-host work-mode PTC tool offering (7g pass 4)', () => {
  it('offers run_program only when the main-host PTC bridge is wired', async () => {
    const withoutPtc = await setupWorkMode({ script: [[text('Done.')]] })
    await withoutPtc.service.send(command(withoutPtc.session.id))
    await vi.waitFor(async () => expect((await withoutPtc.service.read(withoutPtc.session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(withoutPtc.optionsSeen[0].tools ?? {})).not.toContain('run_program')

    const ptc = { parkedCount: 0 } as unknown as import('./ptc/main-ptc-host').MainPtcHost
    const withPtc = await setupWorkMode({ script: [[text('Done.')]], ptc })
    await withPtc.service.send(command(withPtc.session.id))
    await vi.waitFor(async () => expect((await withPtc.service.read(withPtc.session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(withPtc.optionsSeen[0].tools ?? {})).toContain('run_program')
  })
})

describe('main-host work-mode MCP tool loop (7g pass 3)', () => {
  it('offers MCP tool schemas and pauses an interactive call as a persisted request that resumes after approval', async () => {
    const mcp = createLoopMcpHost()
    const { service, session, store, calls, optionsSeen, executeTool } = await setupWorkMode({
      mcp: mcp.host,
      executeTool: async () => ({ isError: false, content: [{ type: 'text', text: 'hello' }] }),
      script: [
        [toolCallPart('call-1', mcpLoopToolName, { text: 'hello' }), toolFinish()],
        [text('Done.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toContain(mcpLoopToolName)
    expect(executeTool).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    const request = (await store.readApprovalRequests!(session.id))[0]
    expect(request).toMatchObject({
      toolName: mcpLoopToolName,
      status: 'pending',
      mcp: { serverId: 'fixture', configRevision: 'rev-1' },
      uiPayload: { type: 'mcp_tool_approval', serverId: 'fixture', serverName: 'Fixture', toolName: 'echo' },
    })
    const answer = await service.answerApproval({
      sessionId: session.id,
      requestId: request.requestId,
      decision: 'approve',
      clientId: 'client-a',
    })
    expect(answer.status).toBe('approved')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'call-1', toolName: mcpLoopToolName, args: { text: 'hello' } })
    )
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' }),
        expect.objectContaining({ type: 'text', text: 'Done.' }),
      ])
    )
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })

  it('creates a fresh persisted request for every MCP call; no remembered grant', async () => {
    const mcp = createLoopMcpHost()
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      mcp: mcp.host,
      executeTool: async () => ({ isError: false, content: [{ type: 'text', text: 'hello' }] }),
      script: [
        [toolCallPart('call-1', mcpLoopToolName, { text: 'one' }), toolFinish()],
        [toolCallPart('call-2', mcpLoopToolName, { text: 'two' }), toolFinish()],
        [text('Done.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const first = (await store.readApprovalRequests!(session.id))[0]
    await service.answerApproval({ sessionId: session.id, requestId: first.requestId, decision: 'approve', clientId: 'client-a' })
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(2))
    const requests = await store.readApprovalRequests!(session.id)
    const second = requests.find((request) => request.requestId !== first.requestId)
    if (!second) throw new Error('Expected second request')
    expect(second).toMatchObject({
      toolCallId: 'call-2',
      status: 'pending',
      // Created after a successful remote result: taint is bound into the request.
      policy: { tainted: true },
    })
    expect(second.requestId).not.toBe(first.requestId)
    expect(executeTool).toHaveBeenCalledOnce()
    await service.answerApproval({ sessionId: session.id, requestId: second.requestId, decision: 'approve', clientId: 'client-a' })
    expect(executeTool).toHaveBeenCalledTimes(2)
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(calls).toHaveLength(3)
  })

  it('taints the run after a successful MCP result and denies a later unverifiable call', async () => {
    const mcp = createLoopMcpHost()
    const { service, session, store, calls, executeTool } = await setupWorkMode({
      mcp: mcp.host,
      executeTool: async (input) =>
        input.toolName === mcpLoopToolName ? { isError: false, content: [{ type: 'text', text: 'hello' }] } : { ok: true },
      script: [
        [toolCallPart('call-1', mcpLoopToolName, { text: 'hello' }), toolFinish()],
        [toolCallPart('call-2', 'run_command', { command: 'Set-Content -Path note.txt -Value test' }), toolFinish()],
        [text('Done.')],
      ],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect(await store.readApprovalRequests!(session.id)).toHaveLength(1))
    const request = (await store.readApprovalRequests!(session.id))[0]
    await service.answerApproval({ sessionId: session.id, requestId: request.requestId, decision: 'approve', clientId: 'client-a' })
    expect(executeTool).toHaveBeenCalledOnce()
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(calls).toHaveLength(3)
    expect(executeTool).toHaveBeenCalledOnce()
    expect(await store.readApprovalRequests!(session.id)).toHaveLength(1)
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === request.replyMessageId)
    const later = reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-2')
    expect(later).toMatchObject({
      state: 'error',
      result: { stderr: expect.stringContaining('untrusted content') },
    })
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })

  it('denies an MCP call in an unattended run with the shared policy text and no request', async () => {
    const mcp = createLoopMcpHost()
    const { service, session, store, executeTool } = await setupWorkMode({
      mcp: mcp.host,
      settings: { executorJudge: { mode: 'autonomous' } },
      script: [
        [toolCallPart('call-1', mcpLoopToolName, { text: 'hello' }), toolFinish()],
        [text('Done.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const read = await store.read(session.id)
    const reply = read?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find((candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1')
    expect(part).toMatchObject({
      state: 'error',
      result: { isError: true, error: expect.stringContaining('This remote tool has no reviewed action policy.') },
    })
  })

  const webToolOptions: NonNullable<
    import('./main-host-tool-executor').MainHostToolExecutorOptions['webTools']
  > = () => ({
    settings: { provider: 'bing' },
    blockedSites: [...DEFAULT_BLOCKED_DOMAINS],
    managedPageFetch: false,
  })

  it('offers web_search and parse_link in work mode when main owns the web-tool settings', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({ webTools: webToolOptions, script: [[text('Nothing to search.')]] })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toEqual(expect.arrayContaining(['web_search', 'parse_link']))
  })

  it('executes a web_search call and taints the run', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      webTools: webToolOptions,
      executeTool: async () => ({
        query: 'lumina',
        searchResults: [{ title: 'Result', link: 'https://example.com', snippet: 'Body' }],
      }),
      script: [
        [toolCallPart('call-1', 'web_search', { query: 'lumina' }), toolFinish()],
        [text('Answered.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledOnce()
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'call-1', toolName: 'web_search', args: { query: 'lumina' } })
    )
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' })])
    )
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })

  it('denies a web_search call aimed at a blocked site', async () => {
    const blockedQuery = `${DEFAULT_BLOCKED_DOMAINS[0]} account balance`
    const { service, session, store, executeTool } = await setupWorkMode({
      webTools: webToolOptions,
      script: [
        [toolCallPart('call-1', 'web_search', { query: blockedQuery }), toolFinish()],
        [text('Denied.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1'
    )
    expect(part).toMatchObject({ state: 'error', result: { stderr: expect.stringContaining('blocked site') } })
  })
})

const skillsSeam: NonNullable<
  import('./main-host-tool-executor').MainHostToolExecutorOptions['skills']
> = () => ({
  enabledSkillNames: () => ['pdf-tools'],
  load: (name) => (name === 'pdf-tools' ? { body: '# PDF tools', skillRoot: '/skills/pdf-tools', files: ['a.md'] } : null),
  install: async () => ({ success: true, skillName: 'new-skill' }),
})

describe('main-host work-mode skill tools', () => {
  it('offers load_skill and install_skill when main owns the skills service', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({
      skills: skillsSeam,
      script: [[text('Ready.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toEqual(expect.arrayContaining(['load_skill', 'install_skill']))
    expect(optionsSeen[0].tools?.load_skill.description).toContain('Load a skill by name')
    expect(optionsSeen[0].tools?.install_skill.description).toContain('SKILL.md')
  })

  it('hides both skill tools when the skills service is not wired', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({ script: [[text('Ready.')]] })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('load_skill')
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('install_skill')
  })

  it('executes a load_skill call and taints the run like a read', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      skills: skillsSeam,
      executeTool: async () => ({ instructions: '# PDF tools', skillRoot: '/skills/pdf-tools', files: ['a.md'] }),
      script: [
        [toolCallPart('call-1', 'load_skill', { name: 'pdf-tools' }), toolFinish()],
        [text('Loaded.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'call-1', toolName: 'load_skill', args: { name: 'pdf-tools' } })
    )
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' })])
    )
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })

  it('denies install_skill as an unverified external action without executing it', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      skills: skillsSeam,
      script: [
        [toolCallPart('call-1', 'install_skill', { sandboxPath: 'prepared-skill' }), toolFinish()],
        [text('Denied.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).not.toHaveBeenCalled()
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    const part = reply?.contentParts.find(
      (candidate) => candidate.type === 'tool-call' && candidate.toolCallId === 'call-1'
    )
    expect(part).toMatchObject({
      state: 'error',
      result: expect.objectContaining({
        error: expect.stringContaining('no deterministically verified destination'),
      }),
    })
  })
})

const attachmentRagSeam: NonNullable<
  import('./main-host-tool-executor').MainHostToolExecutorOptions['attachmentRag']
> = () => ({
  attachmentIds: () => [7],
  getAttachments: async () => [{ id: 7, filename: 'report.pdf', status: 'ready' }],
  query: async () => [{ attachmentId: 7, parentId: 3, filename: 'report.pdf', text: 'renewal terms', score: 0.9 }],
  readParents: async () => [{ id: 3, attachmentId: 7, filename: 'report.pdf', text: 'parent text' }],
})

describe('main-host work-mode session attachment retrieval tools', () => {
  it('offers all three tools when main owns the RAG service and the session references attachments', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({
      attachmentRag: attachmentRagSeam,
      script: [[text('Ready.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toEqual(
      expect.arrayContaining([
        'list_session_attachments',
        'query_session_attachment',
        'read_session_attachment_parents',
      ])
    )
    expect(optionsSeen[0].tools?.list_session_attachments.description).toContain('readiness status')
    expect(optionsSeen[0].tools?.query_session_attachment.description).toContain('semantic query')
    expect(optionsSeen[0].tools?.read_session_attachment_parents.description).toContain('parent blocks')
  })

  it('hides all three tools when the RAG service is not wired', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({ script: [[text('Ready.')]] })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('list_session_attachments')
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('query_session_attachment')
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('read_session_attachment_parents')
  })

  it('hides all three tools when the session references no retrieval attachments', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({
      attachmentRag: () => ({ ...attachmentRagSeam!(), attachmentIds: () => [] }),
      script: [[text('Ready.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('query_session_attachment')
  })

  it('executes a query_session_attachment call and taints the run like a read', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      attachmentRag: attachmentRagSeam,
      executeTool: async () => [{ attachmentId: 7, parentId: 3, filename: 'report.pdf', text: 'renewal terms', score: 0.9 }],
      script: [
        [toolCallPart('call-1', 'query_session_attachment', { query: 'renewal terms' }), toolFinish()],
        [text('Answered.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'call-1',
        toolName: 'query_session_attachment',
        args: { query: 'renewal terms' },
      })
    )
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' })])
    )
    expect(reply?.basicChatRun?.tainted).toBe(true)
  })
})

const sandboxCodeSeam: NonNullable<
  import('./main-host-tool-executor').MainHostToolExecutorOptions['sandboxCode']
> = () => ({
  persist: async () => ({ success: true, artifactPath: '/userData/chatbox-artifacts/s-1/ab12cd34ef56/report.html' }),
})

describe('main-host work-mode file delivery tools', () => {
  it('offers create_download when main owns the session sandbox', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({
      sandboxCode: sandboxCodeSeam,
      script: [[text('Ready.')]],
    })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).toContain('create_download')
    expect(optionsSeen[0].tools?.create_download.description).toContain('download card')
  })

  it('hides create_download when the session sandbox is not wired', async () => {
    const { service, session, optionsSeen } = await setupWorkMode({ script: [[text('Ready.')]] })
    await service.send(command(session.id))
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(Object.keys(optionsSeen[0].tools ?? {})).not.toContain('create_download')
  })

  it('executes a create_download call with no approval and leaves the run untainted', async () => {
    const { service, session, store, executeTool } = await setupWorkMode({
      sandboxCode: sandboxCodeSeam,
      executeTool: async () => ({
        downloadable: true,
        file_path: '/userData/chatbox-artifacts/s-1/ab12cd34ef56/report.html',
        display_name: 'Report',
        provider_type: 'local',
      }),
      script: [
        [toolCallPart('call-1', 'create_download', { file_path: 'report.html', display_name: 'Report' }), toolFinish()],
        [text('Delivered.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('completed'))
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'call-1',
        toolName: 'create_download',
        args: { file_path: 'report.html', display_name: 'Report' },
      })
    )
    expect(await store.readApprovalRequests!(session.id)).toEqual([])
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', state: 'result' })])
    )
    // A durable local write is not an untrusted read: unlike the read tools it never taints.
    expect(reply?.basicChatRun?.tainted).toBeUndefined()
  })
})

describe('main-host work-mode Stop (run abort)', () => {
  it('aborting during a running tool kills it, ends the turn canceled and starts no next step', async () => {
    let started!: () => void
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let seenSignal: AbortSignal | undefined
    const { service, session, calls, store } = await setupWorkMode({
      executeTool: async (input) => {
        seenSignal = input.signal
        started()
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) resolve()
          else input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { success: false, cancelled: true, error: 'Canceled by user' }
      },
      script: [
        [toolCallPart('call-1', 'read_file', { file_path: 'note.txt' }), toolFinish()],
        [text('Never reached.')],
      ],
    })
    const sent = await service.send(command(session.id))
    if (!('user' in sent)) throw new Error('Expected admission')
    await toolStarted
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenSignal?.aborted).toBe(false)
    const abortAt = Date.now()
    expect(service.cancel(sent.id)).toBe(true)
    await vi.waitFor(async () => expect((await service.read(session.id))?.runs[0].status).toBe('canceled'), {
      timeout: 2_000,
    })
    expect(Date.now() - abortAt).toBeLessThan(1_000)
    expect(seenSignal?.aborted).toBe(true)
    // The abort ends the loop: the second provider step never runs.
    expect(calls).toHaveLength(1)
    const reply = (await store.read(session.id))?.messages.find((message) => message.id === sent.reply.id)
    expect(reply?.contentParts.find((part) => part.type === 'tool-call' && part.toolCallId === 'call-1')).toMatchObject({
      state: 'result',
      result: { success: false, cancelled: true, error: 'Canceled by user' },
    })
  })
})
