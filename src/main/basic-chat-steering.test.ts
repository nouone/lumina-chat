// Slice 7e pass 2: mid-stream steering for a single-shot main-host stream.
import 'fake-indexeddb/auto'
import { randomUUID } from 'node:crypto'
import { SessionEventBus } from '@chatbox/core/application/session'
import { BasicChatSessionRows } from '@shared/basic-chat-session-rows'
import { InferenceScheduler } from '@shared/inference/local-scheduler'
import type { BasicChatSession } from '@shared/basic-chat-runs'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { getMessageText } from '@shared/utils/message'
import type { Message, Settings } from '@shared/types'
import type { ModelMessage } from 'ai'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { BasicChatRunService } from './basic-chat-run-service'
import { resetBasicChatSteeringForTests } from './basic-chat-steering'

const closeConnections: (() => void)[] = []
const selection = { provider: 'test-provider', modelId: 'test-model' }
const text = (value: string): ModelStreamPart => ({ type: 'text-delta', id: 'text', text: value })
const textStart = (): ModelStreamPart => ({ type: 'text-start', id: 'text' })

const globalSettings = {
  compactionThreshold: 0.4,
  autoCompaction: true,
  language: 'en',
  defaultChatModel: selection,
  providers: { 'test-provider': { models: [{ modelId: 'test-model', contextWindow: 1000 }] } },
} as unknown as Settings

afterEach(() => {
  for (const close of closeConnections.splice(0)) close()
  resetBasicChatSteeringForTests()
  vi.unstubAllGlobals()
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function promptText(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n')
}

function promptView(prompt: ModelMessage[]): [string, string][] {
  return prompt.map((message) => [message.role, promptText(message)])
}

function messageView(message: Message): [string, string, boolean] {
  return [message.role, getMessageText(message), message.steered === true]
}

async function setupSteering(
  makeStream: (store: BasicChatSessionRows, sessionId: string) => (prompt: ModelMessage[], options: ChatStreamOptions) => AsyncGenerator<ModelStreamPart>
) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const rows = new IndexedDBSessionRowStore()
  closeConnections.push(() => rows.close())
  const repository = new CurrentSessionRepository({ rowStore: rows, metaStorage: new IndexedDBSessionMetaStorage() })
  const store = new BasicChatSessionRows(repository, rows, new SessionEventBus())
  let session!: BasicChatSession
  const service = new BasicChatRunService(
    store,
    new InferenceScheduler(),
    async () => ({
      model: {
        chatStream: (prompt, options) => makeStream(store, session.id)(prompt, options),
        paint: async () => [],
      },
      concurrency: 1,
    }),
    vi.fn(),
    undefined,
    undefined,
    () => globalSettings
  )
  session = await service.create(selection)
  return { service, session, store }
}

const queued = (sessionId: string, commandId: string, body: string) => ({
  sessionId,
  commandId,
  text: body,
})

describe('main-host mid-stream steering', () => {
  it('injects a requested steer mid-reply, persisting it before the model sees it', async () => {
    const resume = gate()
    const events: string[] = []
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering((store, sessionId) => async function* (prompt) {
      const requestIndex = prompts.length
      prompts.push(prompt)
      events.push(`request-${requestIndex}`)
      if (requestIndex === 0) {
        yield text('partial ')
        await resume.promise
        yield text('kept ')
        return
      }
      // Read the durable transcript before this continuation request yields
      // anything: the model can only be shown what the session actually holds.
      const durable = await store.read(sessionId)
      const durableHasSteer = durable?.messages.some(
        (message) => message.role === 'user' && message.steered === true && getMessageText(message) === 'please steer'
      )
      events.push(durableHasSteer ? 'persisted-before-model' : 'missing-steer')
      yield text('after steer')
    })
    const originalInsert = store.insertMessageAfter!.bind(store)
    store.insertMessageAfter = async (sessionId, message, afterMessageId) => {
      await originalInsert(sessionId, message, afterMessageId)
      events.push('steered-persisted')
    }

    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => getMessageText(message).includes('partial '))).toBe(true)
    })
    const steerId = randomUUID()
    await expect(service.send(queued(session.id, steerId, 'please steer'))).resolves.toEqual({
      status: 'queued',
      entryId: steerId,
    })
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerId })).resolves.toBe(true)

    resume.resolve()
    await send
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(2)
    expect(promptView(prompts[1]!)).toEqual([
      ['user', 'first'],
      ['assistant', 'partial kept '],
      ['user', 'please steer'],
    ])
    expect(events).toEqual(['request-0', 'steered-persisted', 'request-1', 'persisted-before-model'])

    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['assistant', 'partial kept ', false],
      ['user', 'please steer', true],
      ['assistant', 'after steer', false],
    ])
    expect(transcript[1]).toMatchObject({ generating: false, finishReason: 'steered' })
    expect(transcript[3]).toMatchObject({ generating: false })
    expect(read?.session.runs).toHaveLength(1)
    expect(getMessageText(read!.session.runs[0]!.reply)).toBe('after steer')
  })

  it('keeps correct causal order across two sequential steers in one generation', async () => {
    const firstGate = gate()
    const secondGate = gate()
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering(() => async function* (prompt) {
      const requestIndex = prompts.length
      prompts.push(prompt)
      if (requestIndex === 0) {
        yield text('seg1 ')
        await firstGate.promise
        yield text('seg1b ')
      } else if (requestIndex === 1) {
        yield text('seg2 ')
        await secondGate.promise
        yield text('seg2b ')
      } else {
        yield text('final')
      }
    })

    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => getMessageText(message).includes('seg1 '))).toBe(true)
    })
    const steerOne = randomUUID()
    const steerTwo = randomUUID()
    await service.send(queued(session.id, steerOne, 'steer one'))
    await service.send(queued(session.id, steerTwo, 'steer two'))
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerOne })).resolves.toBe(true)

    firstGate.resolve()
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => message.generating === true && getMessageText(message).includes('seg2 '))).toBe(true)
    }, { timeout: 5000 })
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerTwo })).resolves.toBe(true)

    secondGate.resolve()
    await send
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(3)
    expect(promptView(prompts[1]!)).toEqual([
      ['user', 'first'],
      ['assistant', 'seg1 seg1b '],
      ['user', 'steer one'],
    ])
    expect(promptView(prompts[2]!)).toEqual([
      ['user', 'first'],
      ['assistant', 'seg1 seg1b '],
      ['user', 'steer one'],
      ['assistant', 'seg2 seg2b '],
      ['user', 'steer two'],
    ])

    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['assistant', 'seg1 seg1b ', false],
      ['user', 'steer one', true],
      ['assistant', 'seg2 seg2b ', false],
      ['user', 'steer two', true],
      ['assistant', 'final', false],
    ])
    expect(transcript[1]).toMatchObject({ finishReason: 'steered' })
    expect(transcript[3]).toMatchObject({ finishReason: 'steered' })
    expect(read?.session.runs).toHaveLength(1)
    expect(getMessageText(read!.session.runs[0]!.reply)).toBe('final')
  })

  it('consumes two requested steers at one boundary in queue order', async () => {
    const resume = gate()
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering(() => async function* (prompt) {
      const requestIndex = prompts.length
      prompts.push(prompt)
      if (requestIndex === 0) {
        yield text('a ')
        await resume.promise
        yield text('b ')
      } else {
        yield text('done')
      }
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => getMessageText(message).includes('a '))).toBe(true)
    })
    const steerOne = randomUUID()
    const steerTwo = randomUUID()
    await service.send(queued(session.id, steerOne, 'one'))
    await service.send(queued(session.id, steerTwo, 'two'))
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerOne })).resolves.toBe(true)
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerTwo })).resolves.toBe(true)

    resume.resolve()
    await send
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(2)
    expect(promptView(prompts[1]!)).toEqual([
      ['user', 'first'],
      ['assistant', 'a b '],
      ['user', 'one'],
      ['user', 'two'],
    ])
    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['assistant', 'a b ', false],
      ['user', 'one', true],
      ['user', 'two', true],
      ['assistant', 'done', false],
    ])
  })

  it('does not inject a steer whose conversation anchor has diverged', async () => {
    const resume = gate()
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering(() => async function* (prompt) {
      prompts.push(prompt)
      if (prompts.length === 1) {
        yield text('partial ')
        await resume.promise
        yield text('kept')
        return
      }
      yield text('must not be requested')
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => getMessageText(message).includes('partial '))).toBe(true)
    })
    const steerId = randomUUID()
    await service.send(queued(session.id, steerId, 'wrong fork'))
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerId })).resolves.toBe(true)

    // Re-anchor the requested item outside the active conversation path, as a
    // fork or thread switch would have left it.
    const entries = await store.readQueuedRequests(session.id)
    const entry = entries.find((candidate) => candidate.id === steerId)
    if (!entry || entry.kind !== 'message') throw new Error('Missing queued steer entry')
    await store.removeQueuedRequest(session.id, steerId)
    await store.queueRequest(session.id, {
      ...entry,
      conversationAnchorId: randomUUID(),
      steerRequested: true,
    })

    resume.resolve()
    await send
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
      const remaining = await store.readQueuedRequests(session.id)
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({ id: steerId, kind: 'message' })
      expect(remaining[0] && 'steerRequested' in remaining[0] ? remaining[0].steerRequested : undefined).toBeUndefined()
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(1)
    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['assistant', 'partial kept', false],
    ])
    expect(transcript.some((message) => message.steered === true)).toBe(false)
  })

  it('leaves an unflagged queued message waiting for the turn to settle', async () => {
    const resume = gate()
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering(() => async function* (prompt) {
      const requestIndex = prompts.length
      prompts.push(prompt)
      if (requestIndex === 0) {
        yield text('first ')
        await resume.promise
        yield text('done')
        return
      }
      yield text('second reply')
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect([...(read?.messages ?? []), ...(read?.session.runs.map((run) => run.reply) ?? [])].some((message) => getMessageText(message).includes('first '))).toBe(true)
    })
    await service.send(queued(session.id, randomUUID(), 'second'))
    resume.resolve()
    await send
    await vi.waitFor(async () => {
      const read = await store.read(session.id)
      expect(read?.session.runs).toHaveLength(2)
      expect(read?.session.runs.every((run) => run.status === 'completed')).toBe(true)
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(2)
    expect(promptView(prompts[0]!)).toEqual([['user', 'first']])
    expect(promptView(prompts[1]!)).toEqual([
      ['user', 'first'],
      ['assistant', 'first done'],
      ['user', 'second'],
    ])
    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['assistant', 'first done', false],
      ['user', 'second', false],
      ['assistant', 'second reply', false],
    ])
    expect(transcript.some((message) => message.finishReason === 'steered')).toBe(false)
  })

  it('handles a steer that arrives before the segment has produced any output', async () => {
    const resume = gate()
    const prompts: ModelMessage[][] = []
    const { service, session, store } = await setupSteering(() => async function* (prompt) {
      const requestIndex = prompts.length
      prompts.push(prompt)
      if (requestIndex === 0) {
        yield textStart()
        await resume.promise
        yield textStart()
        yield text('never pulled')
        return
      }
      yield text('answer after early steer')
    })
    const send = service.send(queued(session.id, randomUUID(), 'first'))
    await vi.waitFor(async () => {
      expect(prompts).toHaveLength(1)
    })
    const steerId = randomUUID()
    await service.send(queued(session.id, steerId, 'steer early'))
    await expect(service.requestSteer({ sessionId: session.id, entryId: steerId })).resolves.toBe(true)
    resume.resolve()
    await send
    await vi.waitFor(async () => {
      expect((await service.read(session.id))?.runs[0]?.status).toBe('completed')
      expect(await store.readQueuedRequests(session.id)).toEqual([])
    }, { timeout: 5000 })

    expect(prompts).toHaveLength(2)
    expect(promptView(prompts[1]!)).toEqual([
      ['user', 'first'],
      ['user', 'steer early'],
    ])
    const read = await store.read(session.id)
    const transcript = read?.messages.filter((message) => message.role === 'user' || message.role === 'assistant') ?? []
    expect(transcript.map(messageView)).toEqual([
      ['user', 'first', false],
      ['user', 'steer early', true],
      ['assistant', 'answer after early steer', false],
    ])
  })
})
