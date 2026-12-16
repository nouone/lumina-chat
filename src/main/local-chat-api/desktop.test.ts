import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_API_CHANNELS } from '../../shared/local-chat-api'

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  handle: vi.fn(),
  once: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  start: vi.fn(),
  copy: vi.fn(),
  open: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: () => 'test-profile', once: mocks.once },
  ipcMain: { on: mocks.on, handle: mocks.handle },
  clipboard: { writeText: mocks.copy },
  shell: { openExternal: mocks.open },
}))
vi.mock('node:fs', () => ({
  default: {
    readFileSync: () => {
      throw new Error('No saved settings')
    },
    writeFileSync: mocks.writeFileSync,
    renameSync: mocks.renameSync,
  },
}))
vi.mock('./server', () => ({ startLocalChatApi: mocks.start }))
import { registerLocalChatApi } from './desktop'
import { setMainBasicChatGateway, type BasicChatRunGateway } from '../basic-chat-run-gateway'

beforeEach(() => {
  vi.clearAllMocks()
  setMainBasicChatGateway(undefined)
  vi.stubEnv('WAO_API_ENABLED', '')
  vi.stubEnv('WAO_API_TOKEN', '')
  vi.stubEnv('WAO_API_PORT', '')
  mocks.start.mockResolvedValue({ close: vi.fn(), setToken: vi.fn() })
})

async function setup() {
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isLoading: vi.fn(() => true),
    send: vi.fn(),
  })
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  const start = registerLocalChatApi(() => window)
  await start()
  const handler = (channel: string) => mocks.handle.mock.calls.find((call) => call[0] === channel)![1]
  const listener = (channel: string) => mocks.on.mock.calls.find((call) => call[0] === channel)![1]
  const event = { sender: contents, senderFrame: contents.mainFrame }
  await handler(LOCAL_API_CHANNELS.configure)(event, { enabled: true, port: 8087 })
  return { contents, handler, listener, event, dispatch: mocks.start.mock.calls[0][0].dispatch }
}

it('keeps an initialized controller ready during iframe loading and resets it on real page navigation', async () => {
  const { contents, listener, event, dispatch } = await setup()
  expect(await dispatch({ action: 'list' })).toMatchObject({ status: 503 })
  listener('wao-api:ready')(event)
  contents.send.mockImplementation((_channel, envelope) => {
    listener('wao-api:response')(event, envelope.id, { status: 200, body: { items: [] } })
  })
  contents.emit('did-start-navigation', {}, 'about:blank', false, false)
  expect(await dispatch({ action: 'list' })).toMatchObject({ status: 200 })
  contents.emit('did-start-navigation', {}, '#/session/a', true, true)
  expect(await dispatch({ action: 'list' })).toMatchObject({ status: 200 })
  contents.emit('did-start-navigation', {}, 'file:///index.html', false, true)
  expect(await dispatch({ action: 'list' })).toMatchObject({ status: 503 })
  listener('wao-api:ready')(event)
  expect(await dispatch({ action: 'list' })).toMatchObject({ status: 200 })
})

it('allows token copying only from the desktop main frame, not an embedded frame', async () => {
  const { contents, handler, event } = await setup()
  const copy = handler(LOCAL_API_CHANNELS.copyToken)
  expect(() => copy({ sender: contents, senderFrame: {} })).toThrow('desktop window')
  expect(mocks.copy).not.toHaveBeenCalled()
  copy(event)
  expect(mocks.copy).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/))
})

function fakeGateway() {
  const spies = {
    list: vi.fn(async () => ({ status: 200, body: { items: [], folders: [], nextCursor: null, total: 0 } })),
    readChat: vi.fn(async () => ({ status: 200, body: { id: 'chat-id', messages: [] } })),
    readApprovals: vi.fn(async () => [{ requestId: 'req-1', status: 'pending' }]),
    answerApproval: vi.fn(async () => ({
      status: 'approved',
      request: { requestId: 'req-1', status: 'approved', answeredBy: 'http-token' },
    })),
    cancelSession: vi.fn(async () => true),
    readQueue: vi.fn(async () => ({
      entries: [{ kind: 'message', id: 'q1', createdAt: 1, text: 'hi', commandId: 'c' }],
    })),
    requestSteer: vi.fn(async () => true),
  }
  setMainBasicChatGateway(spies as unknown as BasicChatRunGateway)
  return spies
}

async function mainSetup() {
  const gateway = fakeGateway()
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isLoading: vi.fn(() => false),
    send: vi.fn(),
    isDestroyed: vi.fn(() => false),
  })
  // The window is gone: no wao-api:ready was ever posted and the window is destroyed.
  const window = { webContents: contents, isDestroyed: () => true } as unknown as BrowserWindow
  const start = registerLocalChatApi(() => window)
  await start()
  const handler = (channel: string) => mocks.handle.mock.calls.find((call) => call[0] === channel)![1]
  await handler(LOCAL_API_CHANNELS.configure)({ sender: contents, senderFrame: contents.mainFrame }, { enabled: true, port: 8087 })
  const dispatch = mocks.start.mock.calls[0][0].dispatch as (
    call: unknown,
    client: { id: string }
  ) => Promise<{ status: number; body: any }>
  return { gateway, dispatch, client: { id: 'http-token' } }
}

it('serves main-approved actions with no live window and keeps renderer-only actions at 503', async () => {
  const { gateway, dispatch, client } = await mainSetup()
  expect(await dispatch({ action: 'list', limit: 20 }, client)).toMatchObject({ status: 200 })
  expect(gateway.list).toHaveBeenCalledWith({ cursor: undefined, limit: 20 })
  expect(await dispatch({ action: 'read', chatId: 'chat-id', limit: 50 }, client)).toMatchObject({ status: 200 })
  expect(gateway.readChat).toHaveBeenCalledWith({ chatId: 'chat-id', cursor: undefined, limit: 50 })
  expect(await dispatch({ action: 'approvals', chatId: 'chat-id' }, client)).toMatchObject({
    status: 200,
    body: { approvals: [expect.objectContaining({ requestId: 'req-1' })] },
  })
  // Still renderer-only until the send-parity pass: 503 without a window.
  expect(await dispatch({ action: 'send', chatId: 'chat-id', content: 'hi', limit: 50 }, client)).toMatchObject({
    status: 503,
  })
  expect(await dispatch({ action: 'speech', chatId: 'chat-id', messageId: 'm1' }, client)).toMatchObject({
    status: 503,
  })
})

it('answers approvals from main with the server-derived client id and maps outcomes', async () => {
  const { gateway, dispatch, client } = await mainSetup()
  const answer = (decision: 'approve' | 'deny', clientId = 'http-token') =>
    dispatch({ action: 'answer-approval', chatId: 'chat-id', approvalRequestId: 'req-1', decision }, { id: clientId })
  expect(await answer('approve', 'http-browser:abcd0001')).toMatchObject({ status: 200, body: { status: 'approved' } })
  expect(gateway.answerApproval).toHaveBeenCalledWith(
    { sessionId: 'chat-id', requestId: 'req-1', decision: 'approve' },
    'http-browser:abcd0001'
  )
  gateway.answerApproval.mockResolvedValueOnce({ status: 'conflict', request: { status: 'denied' } } as never)
  expect(await answer('deny')).toMatchObject({ status: 409, body: { status: 'conflict' } })
  gateway.answerApproval.mockResolvedValueOnce({ status: 'expired', request: { status: 'expired' } } as never)
  expect(await answer('approve')).toMatchObject({ status: 410, body: { status: 'expired' } })
  gateway.answerApproval.mockRejectedValueOnce(new Error('Approval request does not exist'))
  expect(await answer('deny')).toMatchObject({ status: 404 })
  // Cancel and steer for a chat id are served from main too.
  expect(await dispatch({ action: 'stop', chatId: 'chat-id' }, client)).toMatchObject({
    status: 200,
    body: { stopped: true },
  })
  expect(gateway.cancelSession).toHaveBeenCalledWith('chat-id')
  expect(await dispatch({ action: 'steer', chatId: 'chat-id' }, client)).toMatchObject({
    status: 200,
    body: { steered: true },
  })
  expect(gateway.requestSteer).toHaveBeenCalledWith({ sessionId: 'chat-id', entryId: 'q1' })
})
