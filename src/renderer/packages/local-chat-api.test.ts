import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  folders: vi.fn(async () => [] as { id: string; name: string }[]),
  create: vi.fn(),
  header: vi.fn(),
  history: vi.fn(),
  send: vi.fn(),
  busy: vi.fn(),
  live: vi.fn(),
  messages: vi.fn(),
  speech: vi.fn(),
  updateHeader: vi.fn(),
  settings: vi.fn(() => ({})),
  direct: vi.fn(),
  speakText: vi.fn(),
  blobSet: vi.fn().mockResolvedValue(undefined),
  blobGet: vi.fn(),
  touch: vi.fn(),
  getRecord: vi.fn(),
  enqueue: vi.fn(),
  steer: vi.fn(),
  queues: vi.fn(),
  stopAll: vi.fn(),
  webBrowsing: vi.fn(),
  locks: vi.fn(),
}))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    generationRuntime: { getLiveMessage: mocks.live },
    sessions: {
      readSessionMessages:mocks.messages,
      listSessionsMetaPage: mocks.list,
      listSessionFolders: mocks.folders,
      getSessionHeader: mocks.header,
      readSessionTranscriptWindow: mocks.history,
      updateSessionHeader: mocks.updateHeader,
    },
  },
}))
vi.mock('./local-chat-speech', () => ({
  synthesizeWebReply: (...args: unknown[]) => mocks.speech(...args),
  synthesizeSpeechText: (...args: unknown[]) => mocks.speakText(...args),
}))
vi.mock('@/utils/desktop-direct-request', () => ({
  desktopDirectRequestFromWindow: (...args: unknown[]) => mocks.direct(...args),
}))
vi.mock('@/adapters/CurrentBlobStorage', () => ({
  currentBlobStorage: {
    set: (...args: unknown[]) => mocks.blobSet(...args),
    get: (...args: unknown[]) => mocks.blobGet(...args),
  },
}))
vi.mock('@/storage/StoreStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/storage/StoreStorage')>()
  return { ...actual, StorageKeyGenerator: { ...actual.StorageKeyGenerator, picture: (scope: string) => `picture:${scope}:fixed-test-key` } }
})
vi.mock('@/stores/session/message-queue', () => ({
  enqueueUserMessage: (...args: unknown[]) => mocks.enqueue(...args),
  requestSteerFirstQueuedMessage: (...args: unknown[]) => mocks.steer(...args),
  messageQueueStore: { getState: () => ({ queues: mocks.queues() }) },
}))
vi.mock('@/stores/session/generation-cancellation', () => ({
  stopAllMessageGenerations: (...args: unknown[]) => mocks.stopAll(...args),
}))
vi.mock('@/stores/session/crud', () => ({
  createEmpty: mocks.create,
  touchSessionLastUsed: (...args: unknown[]) => mocks.touch(...args),
}))
vi.mock('@/stores/imageGenerationActions', () => ({
  getImageGenerationService: () => ({ getRecord: (...args: unknown[]) => mocks.getRecord(...args) }),
}))
vi.mock('@/stores/uiStore', () => ({
  uiStore: { getState: () => ({ setSessionWebBrowsing: mocks.webBrowsing }) },
}))
vi.mock('@/stores/session/messages', () => ({ submitNewUserMessage: mocks.send }))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      customProviders: [
        {
          id: 'custom-strata',
          models: [{ modelId: 'qwen-next', type: 'chat', reasoningControl: 'strata' }],
        },
      ],
      getSettings: () => mocks.settings(),
    }),
  },
}))
vi.mock('@/stores/sessionActivityStore', () => ({ isSessionGenerating: mocks.busy }))
vi.mock('@/stores/session/action-guard', () => ({
  getSessionLockStateNow: (...args: unknown[]) => mocks.locks(...args),
}))
import { BASIC_CHAT_RUNS } from '@shared/basic-chat-runs'
import { handleLocalChatCall } from './local-chat-api'
it('turns a refused transcription connection into an actionable service message, not "Access is denied"', async () => {
  // Field report (phone, Nov 17): with the Docker ASR stopped the page read
  // "Voice: Access is denied" - Electron session fetch's message for a dead
  // local port. The user could do nothing with that.
  mocks.settings.mockReturnValue({ textToSpeech: { asrUrl: 'http://localhost:8816' } })
  mocks.direct.mockRejectedValueOnce(new Error('Access is denied.'))
  const result = await handleLocalChatCall({ action: 'asr', content: 'AAAA' })
  expect(result.status).toBe(502)
  expect((result.body as { error: string }).error).toContain('Transcription service is not reachable at http://localhost:8816')
  expect((result.body as { error: string }).error).toContain('Default Models')
  expect((result.body as { error: string }).error).not.toMatch(/access is denied/i)
})

it('keeps genuine HTTP failures and missing configuration as their own errors', async () => {
  mocks.settings.mockReturnValue({ textToSpeech: { asrUrl: 'http://localhost:8816' } })
  mocks.direct.mockResolvedValueOnce({ ok: false, status: 413 } as Response)
  const http = await handleLocalChatCall({ action: 'asr', content: 'AAAA' })
  expect((http.body as { error: string }).error).toBe('Transcription server returned HTTP 413.')
  mocks.settings.mockReturnValue({ textToSpeech: {} })
  const unconfigured = await handleLocalChatCall({ action: 'asr', content: 'AAAA' })
  expect(unconfigured.status).toBe(409)
})

it('names the speech service when synthesis cannot connect', async () => {
  mocks.settings.mockReturnValue({ textToSpeech: { apiBaseUrl: 'http://localhost:8880' } })
  mocks.speakText.mockRejectedValueOnce(new Error('Access is denied.'))
  const result = await handleLocalChatCall({ action: 'speak', content: 'hello' })
  expect(result.status).toBe(502)
  expect((result.body as { error: string }).error).toContain('Speech service is not reachable at http://localhost:8880')
})

it('stores a web image attachment in the desktop blob store and attaches it to the message', async () => {
  const png = 'iVBORw0KGgoBAgMEBQY=' // PNG magic + 4 bytes
  const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'What is this?', image: { data: png, mime: 'image/png' } })
  expect(result.status).toBe(202)
  expect(mocks.blobSet).toHaveBeenCalledWith('picture:web-input:fixed-test-key', `data:image/png;base64,${png}`)
  expect(mocks.send).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      newUserMsg: expect.objectContaining({
        contentParts: [
          expect.objectContaining({ type: 'text', text: 'What is this?' }),
          expect.objectContaining({ type: 'image', storageKey: 'picture:web-input:fixed-test-key' }),
        ],
      }),
    })
  )
})

it('accepts an image-only send with no text', async () => {
  const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: '', image: { data: 'iVBORw0KGgoBAgMEBQY=', mime: 'image/png' } })
  expect(result.status).toBe(202)
})

it('rejects unsupported types, fake bytes and oversized images before storing anything', async () => {
  const bad = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'x', image: { data: 'QUJDREVG', mime: 'application/pdf' } })
  expect(bad.status).toBe(400)
  // valid base64, 12 bytes, but the bytes are not a PNG despite the mime
  const fake = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'x', image: { data: 'QUJDREVGQUJDREVG', mime: 'image/png' } })
  expect(fake.status).toBe(400)
  expect(String((fake.body as { error: string }).error)).toMatch(/does not match/)
  const huge = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'x', image: { data: 'A'.repeat(9 * 1024 * 1024 + 1), mime: 'image/png' } })
  expect(huge.status).toBe(413)
  expect(mocks.blobSet).not.toHaveBeenCalled()
  expect(mocks.send).not.toHaveBeenCalled()
})

it('creates a new chat through the same desktop New Chat controller', async () => {
  mocks.create.mockResolvedValueOnce({ id: 'new-desktop-chat', name: 'New chat' })
  const result = await handleLocalChatCall({ action: 'create' })
  expect(result).toEqual({ status: 201, body: { id: 'new-desktop-chat', name: 'New chat' } })
  expect(mocks.create).toHaveBeenCalledWith('chat')
  expect(mocks.send).not.toHaveBeenCalled()
  expect(mocks.webBrowsing).not.toHaveBeenCalled()
  expect(mocks.updateHeader).not.toHaveBeenCalled()
})

it('files a new chat under a chosen project, rejecting unknown folders', async () => {
  mocks.create.mockResolvedValueOnce({ id: 'filed-chat', name: 'New chat' })
  mocks.folders.mockResolvedValueOnce([{ id: 'f1', name: 'Project X' }])
  const result = await handleLocalChatCall({ action: 'create', folderId: 'f1' })
  expect(result).toEqual({ status: 201, body: { id: 'filed-chat', name: 'New chat' } })
  expect(mocks.updateHeader).toHaveBeenCalledWith('filed-chat', { folderId: 'f1' })
  // An unknown project is an error, not a silent unfiled fallback.
  mocks.create.mockResolvedValueOnce({ id: 'other-chat', name: 'New chat' })
  mocks.folders.mockResolvedValueOnce([])
  const missing = await handleLocalChatCall({ action: 'create', folderId: 'ghost' })
  expect(missing.status).toBe(404)
})

it('flips the desktop web-browsing switch for the chat an existing-chat call names', async () => {
  const result = await handleLocalChatCall({ action: 'set-web-browsing', chatId: 'chat', webBrowsing: true })
  expect(result).toEqual({ status: 200, body: { webBrowsing: true } })
  expect(mocks.webBrowsing).toHaveBeenCalledWith('chat', true)
  const off = await handleLocalChatCall({ action: 'set-web-browsing', chatId: 'chat', webBrowsing: false })
  expect(off).toEqual({ status: 200, body: { webBrowsing: false } })
  expect(mocks.webBrowsing).toHaveBeenCalledWith('chat', false)
})
it('treats a set-web-browsing call without an explicit flag as off', async () => {
  const result = await handleLocalChatCall({ action: 'set-web-browsing', chatId: 'chat' })
  expect(result).toEqual({ status: 200, body: { webBrowsing: false } })
  expect(mocks.webBrowsing).toHaveBeenCalledWith('chat', false)
})
it('flips the desktop web-browsing switch for a chat created with webSearch', async () => {
  // Phone field request: a chat started on the phone must be able to search the
  // web. The toggle is the same persisted per-session map the desktop button
  // writes, so the generation path needs no remote-specific branch.
  mocks.create.mockResolvedValueOnce({ id: 'web-chat', name: 'New chat' })
  const result = await handleLocalChatCall({ action: 'create', webSearch: true })
  expect(result.status).toBe(201)
  expect(mocks.webBrowsing).toHaveBeenCalledWith('web-chat', true)
})
beforeEach(() => {
  vi.clearAllMocks()
  mocks.settings.mockReturnValue({})
  mocks.enqueue.mockReturnValue('queued')
  mocks.steer.mockReturnValue(true)
  mocks.queues.mockReturnValue({})
  mocks.stopAll.mockResolvedValue(undefined)
  mocks.locks.mockResolvedValue({
    generatingReplyCount: 0,
    anyReplyGenerating: false,
    compactionRunning: false,
    awaitingPauseDecision: false,
  })
  mocks.busy.mockReturnValue(false)
  mocks.live.mockReturnValue(undefined)
  mocks.header.mockResolvedValue({ header: { id: 'chat', name: 'Desktop conversation', type: 'chat' }, revision: 5 })
  mocks.send.mockResolvedValue(undefined)
  mocks.blobGet.mockResolvedValue('data:image/png;base64,AA==')
  mocks.getRecord.mockResolvedValue(null)
})
it('uses exactly the desktop Send controller and preserves the existing conversation ID', async () => {
  const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'Question about my documents' })
  expect(result.status).toBe(202)
  expect(mocks.send).toHaveBeenCalledOnce()
  expect(mocks.send).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      needGenerating: true,
      newUserMsg: expect.objectContaining({
        role: 'user',
        contentParts: [{ type: 'text', text: 'Question about my documents' }],
      }),
    })
  )
})
it('queues a web send while the conversation is generating, instead of rejecting it', async () => {
  // Field: "no way to inject ... on mobile but desktop has these features".
  // A phone send during a running reply now rides the desktop message queue.
  mocks.busy.mockReturnValue(true)
  const result = await handleLocalChatCall({ action: 'send', chatId: 'busy', content: 'inject this' })
  expect(result).toEqual({
    status: 202,
    body: expect.objectContaining({ status: 'queued', chatId: 'busy' }) as object,
  })
  expect(mocks.enqueue).toHaveBeenCalledWith(
    'busy',
    expect.objectContaining({
      role: 'user',
      suppressDesktopAutoRead: true,
      contentParts: [{ type: 'text', text: 'inject this' }],
    })
  )
  expect(mocks.send).not.toHaveBeenCalled() // direct submit path untouched
  // queue full keeps the caller informed so the draft is not lost silently
  mocks.enqueue.mockReturnValueOnce('full')
  expect((await handleLocalChatCall({ action: 'send', chatId: 'busy', content: 'x' })).status).toBe(429)
  mocks.busy.mockReturnValue(false)
})

it('stops and steers a running desktop conversation over the API', async () => {
  mocks.busy.mockReturnValue(true)
  const stopped = await handleLocalChatCall({ action: 'stop', chatId: 'chat' })
  expect(stopped.status).toBe(200)
  expect((stopped.body as { stopped: boolean }).stopped).toBe(true)
  expect(mocks.stopAll).toHaveBeenCalledWith('chat')
  const steered = await handleLocalChatCall({ action: 'steer', chatId: 'chat' })
  expect(steered.status).toBe(200)
  expect(mocks.steer).toHaveBeenCalledWith('chat')
  mocks.steer.mockReturnValueOnce(false)
  expect((await handleLocalChatCall({ action: 'steer', chatId: 'chat' })).status).toBe(409)
  mocks.busy.mockReturnValue(false)
  // missing chats still 404 on read (unchanged contract)
  mocks.header.mockResolvedValueOnce(null)
  expect((await handleLocalChatCall({ action: 'read', chatId: 'missing' })).status).toBe(404)
})

it('exposes pending desktop-queue items in read payloads', async () => {
  mocks.queues.mockReturnValueOnce({
    chat: [
      { kind: 'message', id: 'q1', createdAt: 1, message: { id: 'q1', role: 'user', contentParts: [{ type: 'text', text: 'waiting item' }] } },
      { kind: 'message', id: 'q2', inFlight: true, createdAt: 2, message: { id: 'q2', role: 'user', contentParts: [{ type: 'text', text: 'delivering now' }] } },
      { kind: 'compaction', id: 'q3' },
    ],
  })
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat' })
  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({ queued: [{ id: 'q1', text: 'waiting item' }] })
})

it('reads history from the shared session repository, including partial assistant text', async () => {
  mocks.history.mockResolvedValueOnce({
    messages: [
      {
        threadId: 'thread',
        message: {
          id: 'reply',
          role: 'assistant',
          contentParts: [{ type: 'text', text: 'partial reply' }],
          generating: true,
        },
      },
    ],
    older: null,
  })
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat', limit: 50 })
  expect(result.status).toBe(200)
  expect(mocks.history).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'chat', expectedRevision: 5 }))
  expect(result.body).toMatchObject({
    id: 'chat',
    messages: [{ id: 'reply', text: 'partial reply', generating: true }],
  })
})

it('marks steerable only for work-mode sessions, matching the desktop queue rule', async () => {
  mocks.history.mockResolvedValueOnce({ messages: [], older: null })
  const plain = await handleLocalChatCall({ action: 'read', chatId: 'chat', limit: 50 })
  expect(plain.body).toMatchObject({ steerable: false })
  mocks.header.mockResolvedValueOnce({
    header: { id: 'chat', name: 'Work chat', type: 'chat', settings: { agentMode: { value: 'on' } } },
    revision: 5,
  })
  mocks.history.mockResolvedValueOnce({ messages: [], older: null })
  const work = await handleLocalChatCall({ action: 'read', chatId: 'chat', limit: 50 })
  expect(work.body).toMatchObject({ steerable: true })
})

it('lists conversations with live generating state and folder membership for the web chat list', async () => {
  mocks.list.mockResolvedValueOnce({
    items: [
      { id: 'busy', name: 'Busy', type: 'chat', sortOrder: 100 },
      { id: 'filed', name: 'Filed', type: 'chat', folderId: 'f1', sortOrder: 50 },
    ],
    nextCursor: null,
    total: 2,
  })
  mocks.folders.mockResolvedValueOnce([{ id: 'f1', name: 'Project X' }])
  mocks.busy.mockImplementation((sessionId: string) => sessionId === 'busy')
  const result = await handleLocalChatCall({ action: 'list', limit: 50 })
  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({
    items: [
      { id: 'busy', name: 'Busy', generating: true, lastUsed: 100 },
      { id: 'filed', name: 'Filed', generating: false, folderId: 'f1', lastUsed: 50 },
    ],
    folders: [{ id: 'f1', name: 'Project X' }],
  })
})

it('stamps a web-opened chat as last used for the startup resume', async () => {
  const result = await handleLocalChatCall({ action: 'touch', chatId: 'chat' })
  expect(result).toEqual({ status: 200, body: { touched: true } })
  expect(mocks.touch).toHaveBeenCalledWith('chat')
})

it('serves attachment image bytes from the desktop blob store', async () => {
  const result = await handleLocalChatCall({
    action: 'attachment',
    chatId: 'chat',
    attachmentKey: 'picture:web-input:fixed-test-key',
  })
  expect(result).toEqual({ status: 200, body: { url: 'data:image/png;base64,AA==' } })
  expect(mocks.blobGet).toHaveBeenCalledWith('picture:web-input:fixed-test-key')
  mocks.blobGet.mockResolvedValueOnce(null)
  expect(
    (await handleLocalChatCall({ action: 'attachment', chatId: 'chat', attachmentKey: 'picture:missing' })).status
  ).toBe(404)
})

it('projects attachment and generated images as same-origin web URLs in read payloads', async () => {
  mocks.getRecord.mockResolvedValue({ status: 'done', generatedImages: ['picture:image-gen:rec-1'] })
  mocks.history.mockResolvedValueOnce({
    messages: [
      {
        threadId: 'thread',
        message: {
          id: 'u1',
          role: 'user',
          contentParts: [
            { type: 'text', text: 'look' },
            { type: 'image', storageKey: 'picture:web-input:fixed-test-key' },
          ],
        },
      },
      {
        threadId: 'thread',
        message: {
          id: 'a1',
          role: 'assistant',
          contentParts: [
            { type: 'text', text: 'done' },
            {
              type: 'tool-call',
              toolName: 'image generate',
              result: {
                ok: true,
                command: 'image generate',
                accepted: true,
                background: true,
                recordId: 'rec-1',
                status: 'pending',
                startedAt: 1,
                wait: { mode: 'callback', managedBy: 'chatbox', modelShouldPoll: false },
              },
            },
          ],
        },
      },
    ],
    older: null,
  })
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat', limit: 50 })
  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({
    messages: [
      { id: 'u1', images: ['/api/chats/chat/attachment?key=picture%3Aweb-input%3Afixed-test-key'] },
      { id: 'a1', images: ['/api/chats/chat/attachment?key=picture%3Aimage-gen%3Arec-1'] },
    ],
  })
})

it('overlays live engine text so streaming does not wait for the persistence checkpoint', async () => {
  mocks.history.mockResolvedValueOnce({
    messages: [
      {
        threadId: 'thread',
        message: { id: 'reply', role: 'assistant', contentParts: [{ type: 'text', text: '' }], generating: true },
      },
    ],
  })
  mocks.live.mockReturnValueOnce({
    id: 'reply',
    role: 'assistant',
    contentParts: [{ type: 'text', text: 'live token stream' }],
    generating: true,
  })
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat' })
  expect(result.body).toMatchObject({ messages: [{ text: 'live token stream' }] })
})

it('synthesizes only a saved completed assistant reply without exposing speech configuration', async () => {
  const message = {id:'reply',role:'assistant',contentParts:[{type:'text',text:'Hello'}]}
  mocks.messages.mockResolvedValue({messages:[message]})
  mocks.speech.mockResolvedValue({audioBase64:'YXVkaW8=',contentType:'audio/mpeg'})
  const result = await handleLocalChatCall({action:'speech',chatId:'chat',messageId:'reply'})
  expect(result).toEqual({status:200,body:{audioBase64:'YXVkaW8=',contentType:'audio/mpeg'}})
  expect(mocks.messages).toHaveBeenCalledWith({sessionId:'chat',messageIds:['reply']})
  expect(mocks.speech).toHaveBeenCalledWith(message, 'chat')
  mocks.messages.mockResolvedValue({messages:[{...message,generating:true}]})
  expect((await handleLocalChatCall({action:'speech',chatId:'chat',messageId:'reply'})).status).toBe(409)
})
it('marks web sends so Desktop auto-read stays silent', async () => {
  await handleLocalChatCall({action:'send',chatId:'chat',content:'Hello from phone'})
  expect(mocks.send).toHaveBeenCalledWith('chat',expect.objectContaining({newUserMsg:expect.objectContaining({suppressDesktopAutoRead:true})}))
})
it('persists a thinkingEffort into the conversation settings before submitting', async () => {
  let patched: { settings?: Record<string, unknown> } | undefined
  mocks.updateHeader.mockImplementation(async (_id: string, updater: (s: unknown) => unknown) => {
    patched = updater({ id: 'chat', settings: { provider: 'custom-strata', modelId: 'qwen-next' } }) as never
    return patched
  })
  const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'Go on', thinkingEffort: 'off' })
  expect(result.status).toBe(202)
  expect(mocks.updateHeader).toHaveBeenCalledOnce()
  const byModel = patched?.settings?.providerOptionsByModel as Record<string, { openaiCompatible?: { reasoningEffort?: string } }> | undefined
  expect(byModel?.['custom-strata:qwen-next']?.openaiCompatible?.reasoningEffort).toBe('none')
  expect(mocks.send).toHaveBeenCalledOnce()
})
it('sends without touching settings when no thinkingEffort is given', async () => {
  await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'Plain' })
  expect(mocks.updateHeader).not.toHaveBeenCalled()
  expect(mocks.send).toHaveBeenCalledOnce()
})
it('stores voice sends verbatim and only flags them; text sends carry no flag', async () => {
  // The voice answer style rides the system prompt (shared/voice-mode), so the
  // stored user turn is exactly what was said: titles, previews and search
  // never see the instruction.
  await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'What is Nov 8?' })
  const plain = mocks.send.mock.calls[0][1].newUserMsg as { contentParts: { text: string }[]; voiceInput?: boolean }
  expect(plain.contentParts[0].text).toBe('What is Nov 8?')
  expect(plain.voiceInput).toBeUndefined()
  mocks.send.mockClear()
  await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'What is Nov 8?', voice: true })
  const voiced = mocks.send.mock.calls[0][1].newUserMsg as { contentParts: { text: string }[]; voiceInput?: boolean }
  expect(voiced.contentParts[0].text).toBe('What is Nov 8?')
  expect(voiced.voiceInput).toBe(true)
})
it('re-reads a stale cursor page once against the current revision', async () => {
  // The page cursor pins the revision it was cut at; a desktop send bumps it.
  // Load-older must re-stamp the cursor and retry, not surface "changed".
  const cursor = {
    sessionId: 'chat',
    revision: 4,
    threadId: 'thread',
    threadOrder: 0,
    messageId: 'anchor',
    direction: 'before',
    limit: 50,
    maxBytes: 2 * 1024 * 1024,
    scope: 'transcript',
  }
  mocks.history
    .mockRejectedValueOnce(new Error('Conversation changed; refresh and try again'))
    .mockResolvedValueOnce({
      messages: [{ threadId: 'thread', message: { id: 'older', role: 'user', contentParts: [{ type: 'text', text: 'older page' }] } }],
      older: null,
    })
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat', cursor: JSON.stringify(cursor), limit: 50 })
  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({ messages: [{ id: 'older', text: 'older page' }] })
  expect(mocks.history).toHaveBeenCalledTimes(2)
  expect(mocks.history).toHaveBeenLastCalledWith(
    expect.objectContaining({
      expectedRevision: 5,
      cursor: expect.objectContaining({ revision: 5, messageId: 'anchor' }),
    })
  )
})
it('does not retry a cursor read when the revision did not actually move', async () => {
  const cursor = {
    sessionId: 'chat',
    revision: 5,
    threadId: 'thread',
    threadOrder: 0,
    messageId: 'anchor',
    direction: 'before',
    limit: 50,
    maxBytes: 2 * 1024 * 1024,
    scope: 'transcript',
  }
  mocks.history.mockRejectedValueOnce(new Error('Conversation changed; refresh and try again'))
  const result = await handleLocalChatCall({ action: 'read', chatId: 'chat', cursor: JSON.stringify(cursor), limit: 50 })
  expect(result.status).toBe(409)
  expect(mocks.history).toHaveBeenCalledOnce()
})

describe('main-host queue routing (multi-client cutover)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function mainHost(handler: (channel: string, payload: any) => unknown) {
    const invoke = vi.fn(async (channel: string, payload: any) => handler(channel, payload))
    vi.stubGlobal('window', { electronAPI: { mainInferenceScheduling: true, invoke } })
    return invoke
  }

  it('queues a busy web send through the main-host client instead of the renderer store', async () => {
    mocks.busy.mockReturnValue(true)
    const invoke = mainHost((channel, payload) => {
      if (channel === BASIC_CHAT_RUNS.send) return { status: 'queued', entryId: payload.commandId }
      throw new Error(`unexpected ${channel}`)
    })
    const result = await handleLocalChatCall({ action: 'send', chatId: 'busy', content: 'inject this' })
    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ status: 'queued', chatId: 'busy' })
    expect(invoke).toHaveBeenCalledWith(
      BASIC_CHAT_RUNS.send,
      expect.objectContaining({
        sessionId: 'busy',
        text: 'inject this',
        suppressDesktopAutoRead: true,
        commandId: expect.any(String),
      })
    )
    expect(mocks.enqueue).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('detects a main-host-driven turn as busy and queues through the main host', async () => {
    mocks.busy.mockReturnValue(false)
    mocks.locks.mockResolvedValueOnce({
      generatingReplyCount: 1,
      anyReplyGenerating: true,
      compactionRunning: false,
      awaitingPauseDecision: false,
    })
    const invoke = mainHost((channel, payload) => {
      if (channel === BASIC_CHAT_RUNS.send) return { status: 'queued', entryId: payload.commandId }
      throw new Error(`unexpected ${channel}`)
    })
    const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'during main turn' })
    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ status: 'queued', chatId: 'chat' })
    expect(invoke).toHaveBeenCalledWith(
      BASIC_CHAT_RUNS.send,
      expect.objectContaining({ sessionId: 'chat', text: 'during main turn' })
    )
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('maps a full main-host queue to 429 without falling back to the renderer queue', async () => {
    mocks.busy.mockReturnValue(true)
    mainHost((channel) => {
      if (channel === BASIC_CHAT_RUNS.send) throw new Error('Chat queue is full')
      throw new Error(`unexpected ${channel}`)
    })
    const result = await handleLocalChatCall({ action: 'send', chatId: 'busy', content: 'x' })
    expect(result.status).toBe(429)
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('enqueues image/voice busy sends durably through the main-host client with their payload', async () => {
    mocks.busy.mockReturnValue(true)
    const invoke = mainHost((channel, payload) => {
      if (channel === BASIC_CHAT_RUNS.send) return { status: 'queued', entryId: payload.commandId }
      throw new Error(`unexpected ${channel}`)
    })
    const png = 'iVBORw0KGgoBAgMEBQY='
    const result = await handleLocalChatCall({
      action: 'send',
      chatId: 'busy',
      content: 'What is this?',
      voice: true,
      image: { data: png, mime: 'image/png' },
    })
    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ status: 'queued', chatId: 'busy' })
    expect(invoke).toHaveBeenCalledWith(
      BASIC_CHAT_RUNS.send,
      expect.objectContaining({
        sessionId: 'busy',
        text: 'What is this?',
        voice: true,
        image: { data: png, mime: 'image/png' },
      })
    )
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('sends an idle web message through the main-host client as well', async () => {
    mocks.busy.mockReturnValue(false)
    mocks.locks.mockResolvedValueOnce({
      generatingReplyCount: 0,
      anyReplyGenerating: false,
      compactionRunning: false,
      awaitingPauseDecision: false,
    })
    const invoke = mainHost((channel, payload) => {
      if (channel === BASIC_CHAT_RUNS.send) {
        return { id: 'run-1', commandId: payload.commandId, status: 'running', user: { id: 'u1' }, reply: { id: 'r1' } }
      }
      throw new Error(`unexpected ${channel}`)
    })
    const result = await handleLocalChatCall({ action: 'send', chatId: 'chat', content: 'hello', voice: true })
    expect(result.status).toBe(202)
    expect(result.body).toMatchObject({ status: 'accepted', chatId: 'chat' })
    expect(invoke).toHaveBeenCalledWith(
      BASIC_CHAT_RUNS.send,
      expect.objectContaining({
        sessionId: 'chat',
        text: 'hello',
        voice: true,
        suppressDesktopAutoRead: true,
      })
    )
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('projects pending main-host queue entries into the read payload', async () => {
    const invoke = mainHost((channel) => {
      if (channel === BASIC_CHAT_RUNS.readQueue) {
        return {
          entries: [
            { kind: 'message', id: 'q1', createdAt: 1, text: 'waiting on main host', commandId: 'c1' },
            { kind: 'message', id: 'q2', createdAt: 2, text: 'delivering now', commandId: 'c2', inFlight: true },
            { kind: 'compaction', id: 'q3', createdAt: 3 },
          ],
        }
      }
      throw new Error(`unexpected ${channel}`)
    })
    mocks.history.mockResolvedValueOnce({ messages: [], older: null })
    const result = await handleLocalChatCall({ action: 'read', chatId: 'chat', limit: 50 })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ queued: [{ id: 'q1', text: 'waiting on main host' }] })
    expect(invoke).toHaveBeenCalledWith(BASIC_CHAT_RUNS.readQueue, 'chat')
    expect(mocks.queues).not.toHaveBeenCalled()
  })

  it('routes a phone steer request to the first steerable main-host queue entry', async () => {
    const invoke = mainHost((channel, payload) => {
      if (channel === BASIC_CHAT_RUNS.readQueue) {
        return {
          entries: [
            { kind: 'compaction', id: 'c1', createdAt: 1 },
            { kind: 'message', id: 'm1', createdAt: 2, text: 'jump in', commandId: 'm1' },
            { kind: 'message', id: 'm2', createdAt: 3, text: 'later', commandId: 'm2' },
          ],
        }
      }
      if (channel === BASIC_CHAT_RUNS.requestSteer) {
        expect(payload).toEqual({ sessionId: 'chat', entryId: 'm1' })
        return true
      }
      throw new Error(`unexpected ${channel}`)
    })
    const result = await handleLocalChatCall({ action: 'steer', chatId: 'chat' })
    expect(result).toEqual({ status: 200, body: { steered: true } })
    expect(invoke).toHaveBeenCalledWith(BASIC_CHAT_RUNS.requestSteer, { sessionId: 'chat', entryId: 'm1' })
    expect(mocks.steer).not.toHaveBeenCalled()
  })

  it('reports 409 when the main host cannot steer (paused queue or no running host generation)', async () => {
    const invoke = mainHost((channel) => {
      if (channel === BASIC_CHAT_RUNS.readQueue) {
        return {
          entries: [{ kind: 'message', id: 'm1', createdAt: 2, text: 'jump in', commandId: 'm1' }],
          pausedReason: 'stopped',
        }
      }
      throw new Error(`unexpected ${channel}`)
    })
    const paused = await handleLocalChatCall({ action: 'steer', chatId: 'chat' })
    expect(paused.status).toBe(409)
    expect(invoke).not.toHaveBeenCalledWith(BASIC_CHAT_RUNS.requestSteer, expect.anything())

    mainHost((channel) => {
      if (channel === BASIC_CHAT_RUNS.readQueue) {
        return { entries: [{ kind: 'message', id: 'm1', createdAt: 2, text: 'jump in', commandId: 'm1' }] }
      }
      if (channel === BASIC_CHAT_RUNS.requestSteer) return false
      throw new Error(`unexpected ${channel}`)
    })
    const refused = await handleLocalChatCall({ action: 'steer', chatId: 'chat' })
    expect(refused.status).toBe(409)
    expect(mocks.steer).not.toHaveBeenCalled()
  })
})
