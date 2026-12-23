// @vitest-environment jsdom
import { fireEvent, waitFor } from '@testing-library/dom'
import { expect, it, vi } from 'vitest'
import { LOCAL_CHAT_WEB_UI } from './web-ui'

type ChatSnapshot = {
  id: string
  revision: number
  messages: { id: string; role: string; text: string; images?: string[] }[]
}

async function setup(
  readChat?: (url: string) => Promise<ChatSnapshot>,
  options?: { forget?: boolean; scroll?: Record<string, number>; darkScheme?: boolean }
) {
  document.body.innerHTML = LOCAL_CHAT_WEB_UI.split('<body>')[1].split('<script>')[0]
  // The theme toggle follows the OS scheme when nothing is stored; jsdom's
  // matchMedia defaults to dark, so light-scheme tests pin it explicitly.
  if (options?.darkScheme === false) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
  }
  // Folder-collapse state never leaks between tests; the remembered conversation
  // is seeded so the default restore path picks the fixture chat, and `forget`
  // exercises the no-memory default (resume the most recently used chat, never
  // silently create a new one unless the account has no chats at all).
  localStorage.removeItem('wao.folders')
  if (options?.forget) localStorage.removeItem('wao.chat')
  else localStorage.setItem('wao.chat', 'existing-chat')
  if (options?.scroll) localStorage.setItem('wao.scroll', JSON.stringify(options.scroll))
  const history = {
    id: 'existing-chat',
    messages: [{ id: 'a', role: 'assistant', text: '<img src=x onerror=alert(1)>' }],
    generating: false,
  }
  let paired = false
  const chats = [{ id: 'existing-chat', name: 'Desktop chat', lastUsed: 200 }]
  if (readChat) chats.push({ id: 'other-chat', name: 'Other chat', lastUsed: 900 })
  const fetch = vi.fn(
    async (url: string, options?: { method?: string; body?: string; headers?: Record<string, string> }) => {
      if (url.endsWith('/speech') && options?.method === 'POST') return {ok:true,blob:async()=>new Blob(['audio'],{type:'audio/mpeg'})}
      if (url === '/api/chats' && options?.method === 'POST') {
        const chat = { id: 'new-chat', name: 'New chat', lastUsed: 1000 }
        chats.unshift(chat)
        return { ok: true, json: async () => chat }
      }
      if (url === '/api/session' && options?.headers?.Authorization) paired = true
      if (!options?.headers?.Authorization && !paired)
        return { ok: false, json: async () => ({ error: 'Bearer token required' }) }
      return {
        ok: true,
        json: async () =>
          url.startsWith('/api/chats?')
            ? { items: chats, folders: [{ id: 'f1', name: 'Project X' }], nextCursor: null }
            : options?.method === 'POST'
              ? { messageId: 'new-message' }
              : readChat ? await readChat(url) : history,
      }
    }
  )
  const sockets: FakeSocket[] = []
  class FakeSocket {
    onopen?: () => void
    onclose?: () => void
    onmessage?: (event: { data: string }) => void
    send = vi.fn()
    close = vi.fn()
    constructor() {
      sockets.push(this)
    }
  }
  const frame = vi.fn((callback: () => void) => callback())
  const script = LOCAL_CHAT_WEB_UI.match(/<script>([\s\S]*)<\/script>/)![1]
  const timers: (() => unknown)[] = []
  const timeout = vi.fn((callback: () => unknown) => {
    timers.push(callback)
    return timers.length
  })
  new Function('document', 'fetch', 'WebSocket', 'requestAnimationFrame', 'setTimeout', 'clearTimeout', script)(
    document,
    fetch,
    FakeSocket,
    frame,
    timeout,
    vi.fn()
  )
  fireEvent.input(document.getElementById('token')!, { target: { value: 'private-test-token' } })
  fireEvent.submit(document.getElementById('connect-form')!)
  await waitFor(() => expect(document.getElementById('login')!.hidden).toBe(true))
  return { fetch, sockets, frame, timers }
}

it('continues the selected desktop chat, renders response text safely, and sends no model configuration', async () => {
  const { fetch, sockets } = await setup()
  expect(document.getElementById('title')!.textContent).toBe('Desktop chat')
  expect(document.querySelector('#messages img')).toBeNull()
  expect(document.querySelector('.bubble')!.textContent).toContain('<img')
  sockets[0].onopen!()
  expect(sockets[0].send).toHaveBeenCalledWith(
    JSON.stringify({ type: 'subscribe', chatId: 'existing-chat', view: 'web', visible: true })
  )
  fireEvent.input(document.getElementById('content')!, { target: { value: 'Continue our desktop conversation' } })
  fireEvent.submit(document.getElementById('composer')!)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/messages',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ content: 'Continue our desktop conversation' }),
      })
    )
  )
  expect(document.querySelectorAll('header select, aside select, #composer select').length).toBe(0) // No model picker and no header conversation picker; the drawer list is the only chat switcher.
})

it('pastes an image from the clipboard into the pending photo chip and sends it with the message', async () => {
  // Field request (#22 works, "image attach works but not from clipboard"):
  // iOS offers Copy in Photos and screenshot crops; the page must accept a
  // paste event in the message box, not only the camera button.
  const { fetch } = await setup()
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6])
  const file = new File([png], 'clipboard.png', { type: 'image/png' })
  const items = [{ kind: 'file', type: 'image/png', getAsFile: () => file }]
  const pasted = fireEvent.paste(document.getElementById('content')!, { clipboardData: { items, getData: () => '' } })
  await waitFor(() => expect(document.getElementById('snap-chip')!.hidden).toBe(false))
  expect(document.getElementById('snap-name')!.textContent).toBe('clipboard.png')
  expect(pasted).toBe(false) // preventDefault called: text paste suppressed
  // send enabled with no text typed (image alone is a valid send)
  expect((document.getElementById('send') as HTMLButtonElement).disabled).toBe(false)
  fireEvent.input(document.getElementById('content')!, { target: { value: 'what is this?' } })
  fireEvent.submit(document.getElementById('composer')!)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/messages',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"image"'),
      })
    )
  )
  const call = fetch.mock.calls.find((c: unknown[]) => String(c[0]).includes('/messages'))
  const body = JSON.parse(String(call && (call[1] as { body: string }).body))
  expect(body.content).toBe('what is this?')
  expect(body.image.mime).toBe('image/png')
  expect(body.image.data).toBe('iVBORw0KGgoBAgMEBQY=')
  // chip cleared for the next message
  expect(document.getElementById('snap-chip')!.hidden).toBe(true)
})

it('leaves text pastes untouched and rejects non-image pastes', async () => {
  const { fetch } = await setup()
  const textPaste = fireEvent.paste(document.getElementById('content')!, {
    clipboardData: { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], getData: () => 'copied words' },
  })
  expect(textPaste).toBe(true) // not prevented: default text insertion happens
  expect(document.getElementById('snap-chip')!.hidden).toBe(true)
  const pdf = new File([new Uint8Array(20)], 'doc.pdf', { type: 'application/pdf' })
  fireEvent.paste(document.getElementById('content')!, {
    clipboardData: { items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdf }], getData: () => '' },
  })
  // non-image file pastes are ignored silently (a copied document or link is
  // not a photo attempt); only image/* files reach the chip and its checks
  expect(document.getElementById('snap-chip')!.hidden).toBe(true)
  expect(document.getElementById('status')!.dataset.error).toBe('false')
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.objectContaining({ method: 'POST' }))
})

it('keeps message nodes addressable for orientation anchors and survives rotation events without throwing', async () => {
  // Field: rotating the phone lost the scroll position ("have to scroll
  // bigly"). The page now anchors scroll to the first visible message via
  // data-mid; jsdom has no layout so restore is a no-op, but the wiring
  // (attributes stamped, listeners registered, events dispatched) must hold.
  const { fetch } = await setup()
  const first = document.querySelector('#messages article')!
  expect(first).not.toBeNull()
  expect(first.getAttribute('data-mid')).toBe('a') // snapshot message id
  const before = fetch.mock.calls.length
  window.innerWidth = 900 // simulate landscape
  window.dispatchEvent(new Event('resize'))
  window.dispatchEvent(new Event('orientationchange'))
  await new Promise((r) => setTimeout(r, 250)) // resize debounce is 150 ms
  expect(fetch.mock.calls.length).toBe(before) // no network storm from rotation
  expect(document.getElementById('messages')!.children.length).toBeGreaterThan(0)
})

it('names HEIC pastes as the iPhone-format problem with a workaround', async () => {
  // Field: "take a screenshot then delete and keep it, clipboard cant paste".
  // iOS Photos hands the paste event a HEIC the browser cannot decode; the
  // old generic rejection hid the actual cause and the fix.
  const { fetch } = await setup()
  const heic = new File([new Uint8Array(24)], 'IMG_42.jpg', { type: 'image/heic' })
  fireEvent.paste(document.getElementById('content')!, {
    clipboardData: { items: [{ kind: 'file', type: 'image/heic', getAsFile: () => heic }], getData: () => '' },
  })
  await waitFor(() => expect(document.getElementById('status')!.dataset.error).toBe('true'))
  expect(document.getElementById('status')!.textContent).toContain('HEIC')
  expect(document.getElementById('status')!.textContent).toContain('camera button')
  expect(document.getElementById('snap-chip')!.hidden).toBe(true)
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/messages'), expect.objectContaining({ method: 'POST' }))
})

it('replaces the optimistic send bubble with the real message instead of leaving a duplicate at the bottom', async () => {
  // Field report (build #14): typing on the phone, the reply rendered, and then
  // the same user text appeared again at the very bottom - the unkeyed
  // optimistic bubble was never removed once draw() switched to keyed
  // in-place reconciliation, which places the real message above it.
  const { fetch, sockets } = await setup(async () => ({
    id: 'existing-chat',
    revision: 9,
    generating: false,
    messages: [{ id: 'a', role: 'assistant', text: 'earlier reply' }],
  }))
  sockets[0].onopen!()
  fireEvent.input(document.getElementById('content')!, { target: { value: 'sync probe ok' } })
  fireEvent.submit(document.getElementById('composer')!)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/messages',
      expect.objectContaining({ method: 'POST' })
    )
  )
  const users = () =>
    Array.from(document.querySelectorAll('#messages .message.user .message-content'), (node) => node.textContent)
  await waitFor(() => expect(document.querySelector('#messages article[data-pending]')).not.toBeNull())
  expect(users()).toEqual(['sync probe ok']) // placeholder paints immediately
  sockets[0].onmessage!({
    data: JSON.stringify({
      type: 'chat.snapshot',
      status: 200,
      chat: {
        id: 'existing-chat',
        revision: 10,
        generating: false,
        messages: [
          { id: 'a', role: 'assistant', text: 'earlier reply' },
          { id: 'u', role: 'user', text: 'sync probe ok' },
          { id: 'r', role: 'assistant', text: 'SYNC PROBE OK' },
        ],
      },
    }),
  })
  await waitFor(() => expect(document.querySelector('#messages article[data-pending]')).toBeNull())
  expect(users()).toEqual(['sync probe ok']) // exactly one copy: the keyed real message
  // renderedReplies() selects every bubble; the full order proves the real
  // user message landed in server position, not left over at the bottom.
  expect(renderedReplies()).toEqual(['earlier reply', 'sync probe ok', 'SYNC PROBE OK'])
})

function snapshot(revision: number, ...messages: string[]): ChatSnapshot {
  return {
    id: 'existing-chat',
    revision,
    messages: messages.map((id) => ({ id, role: 'assistant', text: id })),
  }
}

function renderedReplies() {
  return Array.from(document.querySelectorAll('#messages .message-content'), (node) => node.textContent)
}

it('keeps the newest reply at the bottom when the live window adds older history', async () => {
  const { fetch, sockets } = await setup(async () => snapshot(20, 'newest'))
  expect(fetch).toHaveBeenCalledWith('/api/chats/existing-chat?view=web&limit=100', expect.anything())
  expect(renderedReplies()).toEqual(['newest'])

  const update = (chat: ChatSnapshot) => sockets[0].onmessage!({
    data: JSON.stringify({ type: 'chat.snapshot', status: 200, chat }),
  })
  update(snapshot(20, 'older', 'newest'))
  expect(renderedReplies()).toEqual(['older', 'newest'])

  update(snapshot(19, 'older'))
  expect(renderedReplies()).toEqual(['older', 'newest'])
})

it('ignores an outstanding refresh from a previous visit to the same conversation', async () => {
  let current = snapshot(19, 'older')
  let pending: Promise<ChatSnapshot> | undefined
  const { timers } = await setup(async (url) =>
    url.includes('other-chat') ? { ...snapshot(1), id: 'other-chat' } : pending ?? current
  )
  expect(renderedReplies()).toEqual(['older'])

  let release!: (chat: ChatSnapshot) => void
  pending = new Promise((resolve) => { release = resolve })
  timers.at(-1)!()
  pending = undefined
  current = snapshot(20, 'older', 'newest')

  const row = (chatId: string) => document.querySelector(`#chats .chat[data-id="${chatId}"]`) as HTMLElement
  fireEvent.click(row('other-chat'))
  await waitFor(() => expect(document.getElementById('status')!.textContent).toBe('Connected to Desktop'))
  fireEvent.click(row('existing-chat'))
  await waitFor(() => expect(renderedReplies()).toEqual(['older', 'newest']))

  release(snapshot(20, 'older'))
  // Drain the pending fetch and JSON promises before checking the rendered result.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(renderedReplies()).toEqual(['older', 'newest'])
})

it('keeps a live update when an earlier refresh returns at the same revision', async () => {
  let response = Promise.resolve(snapshot(20, 'older'))
  const { sockets, timers } = await setup(() => response)
  let release!: (chat: ChatSnapshot) => void
  response = new Promise((resolve) => { release = resolve })
  timers.at(-1)!()

  sockets[0].onmessage!({
    data: JSON.stringify({ type: 'chat.snapshot', status: 200, chat: snapshot(20, 'older', 'newest') }),
  })
  release(snapshot(20, 'older'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(renderedReplies()).toEqual(['older', 'newest'])
})

it('reconnects a remembered browser after a closed stream without asking for its token', async () => {
  const { sockets, timers } = await setup()
  expect((document.getElementById('token') as HTMLInputElement).value).toBe('')
  sockets[0].onclose!()
  expect(document.getElementById('status')!.textContent).toContain('Reconnecting')
  await timers[timers.length - 1]()
  await waitFor(() => expect(sockets.length).toBe(2))
  expect(document.getElementById('login')!.hidden).toBe(true)
})

it('requests a new desktop chat through the API and displays reported processing/generation rates', async () => {
  const { fetch, sockets } = await setup()
  // The + button opens the project picker first; Unfiled is the first option.
  fireEvent.click(document.getElementById('new-chat')!)
  expect(document.getElementById('new-chat-picker')!.hidden).toBe(false)
  fireEvent.click(document.querySelector('#picker-list button')!)
  expect(document.getElementById('new-chat-picker')!.hidden).toBe(true)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith('/api/chats', expect.objectContaining({ method: 'POST', body: '{}' }))
  )
  await waitFor(() => expect(document.getElementById('title')!.textContent).toBe('New chat'))
  await waitFor(()=>expect(sockets.length).toBe(2))
  sockets[sockets.length - 1].onmessage!({
    data: JSON.stringify({
      type: 'chat.snapshot',
      status: 200,
      chat: {
        id: 'new-chat',
        messages: [
          {
            id: 'reply',
            role: 'assistant',
            text: 'Done',
            performance: { totalTokens: 210, processingTokensPerSecond: 500, generationTokensPerSecond: 68.1 },
          },
        ],
      },
    }),
  })
  expect(document.querySelector('.message-meta')!.textContent).toContain('210 tokens')
  expect(document.querySelector('.message-meta')!.textContent).toContain('68 t/s')
})

it('updates a streamed message in place and follows only when already near the bottom', async () => {
  const { sockets, frame } = await setup()
  const area = document.getElementById('messages')!
  Object.defineProperty(area, 'scrollHeight', { configurable: true, value: 1000 })
  Object.defineProperty(area, 'clientHeight', { configurable: true, value: 400 })
  area.scrollTop = 0
  const originalBubble = document.querySelector('.bubble')
  frame.mockClear()
  const update = (text: string) =>
    sockets[0].onmessage!({
      data: JSON.stringify({
        type: 'chat.snapshot',
        status: 200,
        chat: {
          id: 'existing-chat',
          generating: true,
          messages: [{ id: 'a', role: 'assistant', text }],
        },
      }),
    })
  update('A partial reply')
  expect(document.querySelector('.bubble')).toBe(originalBubble)
  expect(originalBubble!.textContent).toBe('A partial reply')
  expect(frame).not.toHaveBeenCalled()
  area.scrollTop = 600
  update('A longer partial reply')
  expect(frame).toHaveBeenCalledOnce()
})

it('shows reply dots while waiting and streaming, then clears them on completion, failure and disconnect', async () => {
  const { sockets } = await setup()
  const update = (chat: Record<string, unknown>) => sockets[0].onmessage!({data:JSON.stringify({type:'chat.snapshot',status:200,chat:{id:'existing-chat',...chat}})})
  const activeDots = () => Array.from(document.querySelectorAll<HTMLElement>('.reply-dots')).filter(d => !d.hidden && !d.closest('[hidden]'))
  update({generating:true,messages:[{id:'user',role:'user',text:'ping'}]})
  expect(activeDots()).toHaveLength(1)
  expect(activeDots()[0].children).toHaveLength(3)
  update({generating:true,messages:[{id:'reply',role:'assistant',text:'Partial',generating:true}]})
  expect(activeDots()).toHaveLength(1)
  expect(document.querySelector('.message-content')!.textContent).toBe('Partial')
  update({generating:false,messages:[{id:'reply',role:'assistant',text:'Done',generating:false}]})
  expect(activeDots()).toHaveLength(0)
  update({generating:true,error:'Provider failed',messages:[]})
  expect(activeDots()).toHaveLength(0)
  update({generating:true,waitingForApproval:true,messages:[]})
  expect(activeDots()).toHaveLength(0)
  update({generating:true,messages:[]})
  expect(activeDots()).toHaveLength(1)
  sockets[0].onclose!()
  expect(activeDots()).toHaveLength(0)
})

it('offers Steer on queued items only when the desktop snapshot says the chat is steerable', async () => {
  const { sockets } = await setup()
  const update = (chat: Record<string, unknown>) => sockets[0].onmessage!({data:JSON.stringify({type:'chat.snapshot',status:200,chat:{id:'existing-chat',...chat}})})
  const steerButtons = () => Array.from(document.querySelectorAll('.qchip button'))
  update({generating:true,queued:[{id:'q1',text:'jump the line'}],messages:[{id:'reply',role:'assistant',text:'working',generating:true}]})
  expect(steerButtons()).toHaveLength(0)
  update({generating:true,steerable:true,queued:[{id:'q1',text:'jump the line'}],messages:[{id:'reply',role:'assistant',text:'working',generating:true}]})
  expect(steerButtons().map((b) => b.textContent)).toEqual(['Steer'])
})

it('tracks other conversations live: renames and generating dots arrive on chat.list', async () => {
  const { sockets } = await setup()
  sockets[0].onmessage!({data:JSON.stringify({type:'chat.list',chats:[{id:'existing-chat',name:'Renamed on Desktop',generating:true},{id:'other',name:'Idle chat'}]})})
  const rows = Array.from(document.querySelectorAll('#chats .chat'))
  expect(rows.map((r) => r.querySelector('.nm')?.textContent)).toEqual(['Renamed on Desktop','Idle chat'])
  expect(rows[0].querySelector('.gen-dot')).not.toBeNull()
  expect(rows[1].querySelector('.gen-dot')).toBeNull()
})

it('groups chats under folder headings from the list payload', async () => {
  const { sockets } = await setup()
  sockets[0].onmessage!({data:JSON.stringify({type:'chat.list',chats:[{id:'loose',name:'Loose chat'},{id:'ins',name:'Filed chat',folderId:'f1'}],folders:[{id:'f1',name:'Project X'}]})})
  const heads = Array.from(document.querySelectorAll('#chats .folder-head'))
  expect(heads.map((h) => h.textContent)).toEqual(['Project X'])
  // A folder head is a collapsible button: folder icon, chevron, expanded by default.
  expect(heads[0].tagName).toBe('BUTTON')
  expect(heads[0].querySelector('svg.chev')).not.toBeNull()
  expect(heads[0].querySelector('svg.fld')).not.toBeNull()
  expect(heads[0].getAttribute('aria-expanded')).toBe('true')
  const groups = Array.from(document.querySelectorAll('#chats .folder-group .chat'))
  expect(groups.map((r) => r.querySelector('.nm')?.textContent)).toEqual(['Filed chat'])
  const top = Array.from(document.querySelectorAll('#chats .chat')).filter((r) => !r.closest('.folder-group'))
  expect(top.map((r) => r.querySelector('.nm')?.textContent)).toEqual(['Loose chat'])
})

it('collapses a folder on tap, persists the state, and re-expands it when its chat is restored', async () => {
  const { sockets } = await setup()
  const push = (chats: object[]) =>
    sockets[0].onmessage!({
      data: JSON.stringify({ type: 'chat.list', chats, folders: [{ id: 'cf1', name: 'Collapse test' }] }),
    })
  push([
    { id: 'existing-chat', name: 'Desktop chat', folderId: 'cf1' },
    { id: 'other-chat', name: 'Other chat', folderId: 'cf1' },
  ])
  const head = () => document.querySelector('#chats .folder-head') as HTMLElement
  const group = () => document.querySelector('#chats .folder-group') as HTMLElement
  expect(group().hidden).toBe(false)

  fireEvent.click(head())
  expect(group().hidden).toBe(true)
  expect(head().getAttribute('aria-expanded')).toBe('false')
  expect(JSON.parse(localStorage.getItem('wao.folders')!)).toEqual(['cf1'])

  // Restoring the chat expands its parent again - the collapse survives the
  // re-render but not a selection that belongs to the folder.
  fireEvent.click(document.querySelector('#chats .chat[data-id="other-chat"]')!)
  fireEvent.click(document.querySelector('#chats .chat[data-id="existing-chat"]')!)
  expect(group().hidden).toBe(false)
  expect(head().getAttribute('aria-expanded')).toBe('true')
  expect(JSON.parse(localStorage.getItem('wao.folders')!)).toEqual([])
})

it('has no per-chat web-search toggle: search is automatic on Desktop', async () => {
  const { fetch } = await setup()
  expect(document.getElementById('web')).toBeNull()
  fireEvent.click(document.getElementById('new-chat')!)
  // The picker opens first; picking Unfiled creates the plain chat.
  fireEvent.click(document.querySelector('#picker-list button')!)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/chats', expect.objectContaining({ method: 'POST', body: '{}' })))
})

it('follows the desktop title lifecycle in the header as the name arrives on chat.list', async () => {
  const { sockets } = await setup()
  expect(document.getElementById('title')!.textContent).toBe('Desktop chat')
  sockets[0].onmessage!({
    data: JSON.stringify({ type: 'chat.list', chats: [{ id: 'existing-chat', name: 'Generated title from Desktop' }, { id: 'other-chat', name: 'Other chat' }] }),
  })
  expect(document.getElementById('title')!.textContent).toBe('Generated title from Desktop')
})

it('remembers the reading position per chat and restores it on return', async () => {
  await setup(undefined, { scroll: { 'existing-chat': 0.4 } })
  const messages = document.getElementById('messages')!
  // jsdom has no layout: fake a scrollable transcript so the fraction math runs.
  Object.defineProperty(messages, 'scrollHeight', { configurable: true, value: 2000 })
  Object.defineProperty(messages, 'clientHeight', { configurable: true, value: 500 })

  // Leaving mid-read stores the current position for the selected chat and
  // arms the restore; coming back lands the transcript at the stored fraction
  // instead of snapping to the newest message.
  Object.defineProperty(document, 'hidden', { configurable: true, value: true })
  fireEvent(document, new Event('visibilitychange'))
  messages.scrollTop = 300
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  fireEvent(document, new Event('visibilitychange'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  // 0.4 * 2000 - 500 = 300 (the anchor path is a no-op in jsdom; the fraction
  // restore is what carries the position).
  expect(messages.scrollTop).toBe(300)
  expect(JSON.parse(localStorage.getItem('wao.scroll')!)).toEqual({ 'existing-chat': 0.4 })
})

it('toggles light and dark with the Desktop-style sun/moon button and remembers the choice', async () => {
  await setup(undefined, { darkScheme: false })
  const toggle = document.getElementById('theme-toggle') as HTMLButtonElement
  // The OS prefers light here: the button shows the sun and offers dark.
  expect(toggle.querySelector('svg')).not.toBeNull()
  expect(toggle.getAttribute('aria-label')).toBe('Switch to dark mode')
  fireEvent.click(toggle)
  expect(localStorage.getItem('wao.theme')).toBe('dark')
  expect(toggle.getAttribute('aria-label')).toBe('Switch to light mode')
  // The stored choice must actually repaint the page: the data-theme attribute
  // rules outrank the OS media query in the stylesheet.
  expect(document.documentElement.dataset.theme).toBe('dark')
  const css = LOCAL_CHAT_WEB_UI.match(/<style>([\s\S]*?)<\/style>/)![1]
  expect(css).toContain(':root[data-theme=dark]{')
  expect(css).toContain(':root[data-theme=light]{')
  fireEvent.click(toggle)
  expect(localStorage.getItem('wao.theme')).toBe('light')
  expect(toggle.getAttribute('aria-label')).toBe('Switch to dark mode')
  expect(document.documentElement.dataset.theme).toBe('light')
})

it('resumes the most recently used chat at startup instead of creating a new one', async () => {
  const { fetch } = await setup(
    async () => ({
      id: 'other-chat',
      revision: 1,
      messages: [{ id: 'a', role: 'assistant', text: 'Other chat reply' }],
      generating: false,
    }),
    { forget: true }
  )
  await waitFor(() => expect(document.getElementById('title')!.textContent).toBe('Other chat'))
  expect(fetch).not.toHaveBeenCalledWith('/api/chats', expect.objectContaining({ method: 'POST', body: '{}' }))
  expect(localStorage.getItem('wao.chat')).toBe('other-chat')
})

it('stamps the opened chat as last used so Desktop agrees on where the user was', async () => {
  const { fetch } = await setup()
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/touch',
      expect.objectContaining({ method: 'POST', body: '{}' })
    )
  )
})

it('renders message images as lazy-loading thumbnails', async () => {
  await setup(async () => ({
    id: 'existing-chat',
    revision: 1,
    messages: [
      {
        id: 'a',
        role: 'user',
        text: 'Look at this',
        images: ['/api/chats/existing-chat/attachment?key=picture%3Aweb'],
      },
      { id: 'b', role: 'assistant', text: 'Noted' },
    ],
    generating: false,
  }))
  const images = document.querySelectorAll('#messages img.chat-image')
  expect(images.length).toBe(1)
  const image = images[0] as HTMLImageElement
  expect(image.getAttribute('src')).toBe('/api/chats/existing-chat/attachment?key=picture%3Aweb')
  expect(image.loading).toBe('lazy')
})

it('files a new chat under a chosen project from the picker', async () => {
  const { fetch } = await setup()
  fireEvent.click(document.getElementById('new-chat')!)
  const option = Array.from(document.querySelectorAll('#picker-list button')).find(
    (button) => (button as HTMLButtonElement).dataset.folder === 'f1'
  )!
  fireEvent.click(option)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ folderId: 'f1' }) })
    )
  )
})

it('closes the project picker without creating a chat when cancelled', async () => {
  const { fetch } = await setup()
  fireEvent.click(document.getElementById('new-chat')!)
  expect(document.getElementById('new-chat-picker')!.hidden).toBe(false)
  fireEvent.click(document.getElementById('picker-cancel')!)
  expect(document.getElementById('new-chat-picker')!.hidden).toBe(true)
  expect(fetch).not.toHaveBeenCalledWith('/api/chats', expect.objectContaining({ method: 'POST', body: '{}' }))
})

it('restores the remembered conversation and keeps the mobile drawer closed by default', async () => {
  await setup()
  expect(localStorage.getItem('wao.chat')).toBe('existing-chat')
  expect(document.getElementById('title')!.textContent).toBe('Desktop chat')
  // Narrow screens hide the aside by CSS transform until .nav-open is set; nothing
  // opens it on load, so the sidebar starts closed on mobile.
  expect(document.body.classList.contains('nav-open')).toBe(false)
  expect(document.body.classList.contains('nav-collapsed')).toBe(false)
})

it('renders executor-judge verdicts under the reply and drives remote approve/reject', async () => {
  // Field: "does the judge output get displayed on mobile". The verdict parts
  // ride the snapshot projection; the page shows the status, the issues, and -
  // while a decision is pending - Approve/Reject against the /judge route.
  const { fetch, sockets: sockets0 } = await setup()
  sockets0[0].onmessage!({
    data: JSON.stringify({
      type: 'chat.snapshot',
      status: 200,
      chat: {
        id: 'existing-chat',
        generating: false,
        messages: [
          {
            id: 'r1',
            role: 'assistant',
            text: 'draft reply',
            judge: [
              {
                runId: 'ej1',
                mode: 'supervised',
                status: 'awaiting_approval',
                cycle: 1,
                maxCycles: 3,
                issues: ['missing null check'],
              },
            ],
          },
        ],
      },
    }),
  })
  const box = document.querySelector('.judge') as HTMLElement
  expect(box).not.toBeNull()
  expect(box.hidden).toBe(false)
  expect(box.textContent).toContain('waiting for your decision')
  expect(box.textContent).toContain('missing null check')
  const approve = Array.from(box.querySelectorAll('button')).find((b) => b.textContent === 'Approve')!
  expect(approve).not.toBeUndefined()
  fireEvent.click(approve)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/judge',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ judge: { action: 'approve' } }) })
    )
  )
  // Settled verdicts paint a labelled badge with no decision buttons.
  sockets0[0].onmessage!({
    data: JSON.stringify({
      type: 'chat.snapshot',
      status: 200,
      chat: {
        id: 'existing-chat',
        generating: false,
        messages: [
          { id: 'r1', role: 'assistant', text: 'draft reply', judge: [{ runId: 'ej1', mode: 'supervised', status: 'pass', cycle: 2, maxCycles: 3, summary: 'looks good' }] },
        ],
      },
    }),
  })
  const settled = document.querySelector('.judge') as HTMLElement
  expect(settled.textContent).toContain('Judge: passed')
  expect(settled.textContent).toContain('looks good')
  expect(settled.querySelector('button')).toBeNull()
})

it('collapses and re-expands the conversation nav on wide screens', async () => {
  await setup()
  const toggle = document.getElementById('nav-toggle')!
  fireEvent.click(toggle)
  expect(document.body.classList.contains('nav-collapsed')).toBe(true)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(document.body.classList.contains('nav-collapsed')).toBe(false)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
})

it('keeps the header to menu, title with a connection dot, and New chat; settings rows live in the drawer', async () => {
  await setup()
  const header = document.querySelector('header')!
  expect(document.getElementById('mobile-chats')).toBeNull()
  expect(document.getElementById('new-chat-mobile')).toBeNull()
  expect(header.querySelector('.chat-id')).toBeNull() // the header no longer echoes the session id
  // The rows hide the hash: no visible chip, but the id still rides the row and
  // its title, so selection and Lamina's cache key are untouched.
  expect(document.querySelector('#chats .chat-id')).toBeNull()
  const row = document.querySelector('#chats .chat') as HTMLElement
  expect(row.dataset.id).toBe('existing-chat')
  expect(row.title).toBe('Desktop chat')
  // New chat left the sidebar for the header, beside the nav toggle.
  expect(document.getElementById('new-chat')!.closest('aside')).toBeNull()
  expect(document.getElementById('new-chat')!.closest('header')).not.toBeNull()

  const credentials = document.getElementById('credentials')!
  expect(credentials.querySelector('svg')).not.toBeNull()
  // Connection, theme and notifications moved out of the header into the drawer footer.
  expect(credentials.closest('aside')).not.toBeNull()
  expect(header.querySelectorAll('button').length).toBe(2)
  expect(header.querySelector('#conn-dot')).not.toBeNull()
  const themeToggle = document.getElementById('theme-toggle')!
  expect(themeToggle.closest('header')).toBeNull()
  expect(themeToggle.closest('aside')).not.toBeNull()
  expect(document.getElementById('push-toggle')!.closest('aside')).not.toBeNull()
  fireEvent.click(credentials) // "This device" opens a status sheet, not the token box
  expect(document.getElementById('device-sheet')!.hidden).toBe(false)
  expect(document.getElementById('login')!.hidden).toBe(true)
  fireEvent.click(document.getElementById('device-token')!) // the token box is still one tap away
  expect(document.getElementById('device-sheet')!.hidden).toBe(true)
  expect(document.getElementById('login')!.hidden).toBe(false)
  expect((document.getElementById('token') as HTMLInputElement).hidden).toBe(false)

  const css = LOCAL_CHAT_WEB_UI.match(/<style>([\s\S]*?)<\/style>/)![1]
  const [base, mobile] = css.split('@media(max-width:680px)')
  expect(header.querySelector('#nav-toggle')).not.toBeNull() // the hamburger lives in the header row, not floating over it
  expect(base).toContain('header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:15px 28px;')
  // The toggle and New chat sit in the header flow on every width: no absolute
  // pin that could overlap the sidebar brand or drift from the title baseline.
  expect(base).toContain('#nav-toggle,#new-chat{flex:none;')
  expect(base).not.toContain('#nav-toggle{position:absolute')
  expect(base).toContain('.header-text{flex:1;min-width:0}')
  expect(base).toContain('h1{font-size:17px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;')
  expect(mobile).toContain('header{padding:9px 12px;') // no gutter guesswork: the button is in the flow
  expect(mobile).toContain('#nav-toggle,#new-chat{width:44px;height:44px;') // 44px touch targets
  expect(mobile).toContain('.header-text{flex:1;min-width:0}') // the title takes the rest and ellipsises

  // Page must never scroll sideways: only code blocks and tables get a scrollbar.
  expect(base).toContain('body{margin:0;height:100dvh;overflow-x:hidden}')
  expect(base).toContain('#messages{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;')
  expect(base).toContain('.message>*{min-width:0;max-width:100%}') // kills the min-content floor that pushed bubbles off-screen
  // Assistant replies render flat on the canvas (no bubble fill); user keeps its bubble.
  expect(base).toContain('.assistant .bubble{white-space:normal;overflow-wrap:anywhere;word-break:normal;min-width:0;max-width:100%;background:transparent;')
  // User bubbles must wrap long unbroken strings too: pre-wrap alone let a
  // keyboard test ("dnenenene...") overflow the bubble and the viewport (2026-12-08).
  expect(base).toContain('.user .bubble{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--lc-message-fill);')
  expect(css).toContain('.bubble img,.bubble video,.bubble canvas,.bubble svg{max-width:100%;height:auto}')
  expect(css).toContain('.bubble pre{white-space:pre;overflow-x:auto;max-width:100%;') // code still scrolls inside the bubble
  expect(css).toContain('.assistant .bubble table{border-collapse:separate;border-spacing:0;display:block;max-width:100%;overflow-x:auto;')
})

it('offers phone audio controls when Safari requires a second playback tap, and releases audio on chat changes',async()=>{
  Object.defineProperty(URL,'createObjectURL',{configurable:true,value:vi.fn(()=> 'blob:phone-speech')})
  Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:vi.fn()})
  const play=vi.spyOn(HTMLMediaElement.prototype,'play').mockRejectedValue(new Error('NotAllowedError'))
  const pause=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{})
  const {fetch}=await setup()
  fireEvent.click(document.querySelector('.message-actions button')!)
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/chats/existing-chat/messages/a/speech',expect.objectContaining({method:'POST',credentials:'same-origin',body:'{}'})))
  await waitFor(()=>expect(document.querySelector<HTMLAudioElement>('audio')!.hidden).toBe(false))
  expect(document.querySelector<HTMLAudioElement>('audio')!.controls).toBe(true)
  expect(document.getElementById('status')!.textContent).toContain('Tap Play')
  fireEvent.click(document.getElementById('refresh')!)
  await waitFor(()=>expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:phone-speech'))
  expect(pause).toHaveBeenCalled()
  play.mockRestore();pause.mockRestore()
})
it('keeps the phone action-button rules after the desktop ones so the cascade favours them', async () => {
  // The base .message-actions rules sit after the first max-width:680px block,
  // so the phone overrides need their own block below them. Measured at 320px:
  // with the old order the buttons rendered blank (icon hidden, label hidden).
  const css = LOCAL_CHAT_WEB_UI.match(/<style>([\s\S]*?)<\/style>/)![1]
  const desktopIcon = css.indexOf('.message-actions svg{display:none}')
  const phoneIcon = css.indexOf('.message-actions svg{display:block}')
  expect(desktopIcon).toBeGreaterThan(-1)
  expect(phoneIcon).toBeGreaterThan(desktopIcon)
  expect(css.indexOf('.message-actions button{width:44px')).toBeGreaterThan(css.indexOf('.message-actions button{font-size:13px'))
  expect(css.indexOf('.message-actions .act-label{display:none}')).toBeGreaterThan(css.indexOf('.message-actions .act-label{line-height:1.2}'))
})
it('draws Read aloud as an icon button that toggles to Stop while the reply plays', async () => {
  Object.defineProperty(URL,'createObjectURL',{configurable:true,value:vi.fn(()=> 'blob:speech-icon')})
  Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:vi.fn()})
  const playSpy=vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue(undefined)
  const pauseSpy=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{})
  try {
    const { fetch } = await setup()
    const actions=document.querySelector('.message-actions')!
    const speak=actions.querySelectorAll('button')[0]
    const idleIcon=speak.querySelector('svg')!.outerHTML
    expect(speak.getAttribute('aria-label')).toBe('Read aloud')
    expect(speak.getAttribute('data-playing')).toBe('false')
    fireEvent.click(speak)
    await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/chats/existing-chat/messages/a/speech',expect.objectContaining({method:'POST'})))
    await waitFor(()=>expect(speak.getAttribute('data-playing')).toBe('true'))
    expect(speak.querySelector('.act-label')!.textContent).toBe('Stop reading')
    expect(speak.querySelector('svg')!.outerHTML).not.toBe(idleIcon)
    fireEvent.click(speak) // a second tap is the stop control
    await waitFor(()=>expect(speak.getAttribute('data-playing')).toBe('false'))
    expect(speak.querySelector('.act-label')!.textContent).toBe('Read aloud')
    expect(speak.querySelector('svg')!.outerHTML).toBe(idleIcon)
  } finally {
    playSpy.mockRestore();pauseSpy.mockRestore()
  }
})
it('copies the whole assistant reply from the icon button and shows copied feedback', async () => {
  const writeText=vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}})
  const { timers } = await setup()
  const actions=document.querySelector('.message-actions')!
  const copy=actions.querySelectorAll('button')[1] // speaker first, copy right next to it, both under the metadata
  const idleIcon=copy.querySelector('svg')!.outerHTML
  expect(copy.querySelector('.act-label')!.textContent).toBe('Copy')
  expect(copy.getAttribute('aria-label')).toBe('Copy')
  const queued=timers.length
  fireEvent.click(copy)
  await waitFor(()=>expect(writeText).toHaveBeenCalledWith('<img src=x onerror=alert(1)>'))
  await waitFor(()=>expect(copy.getAttribute('data-copied')).toBe('true'))
  expect(copy.querySelector('.act-label')!.textContent).toBe('Copied')
  expect(copy.querySelector('svg')!.outerHTML).not.toBe(idleIcon)
  expect(document.getElementById('status')!.textContent).toContain('Copied the full reply')
  await waitFor(()=>expect(timers.length).toBeGreaterThan(queued))
  timers[timers.length-1]() // the feedback timer puts the idle icon back
  expect(copy.getAttribute('data-copied')).toBeNull()
  expect(copy.querySelector('.act-label')!.textContent).toBe('Copy')
  expect(copy.querySelector('svg')!.outerHTML).toBe(idleIcon)
})
it('copies through the selection fallback when no Clipboard API exists (plain http on the LAN)', async () => {
  // Android/iOS browsers only expose navigator.clipboard on secure origins; the
  // phone reaches this page over http://<lan-ip>, so the textarea path is the
  // one that actually runs in the field.
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined})
  let copied: string | undefined
  const exec = vi.fn((command: string) => {
    if (command !== 'copy') return false
    copied = (document.activeElement as HTMLTextAreaElement)?.value
    return true
  })
  Object.defineProperty(document,'execCommand',{configurable:true,value:exec})
  try {
    await setup()
    const copy=document.querySelectorAll('.message-actions button')[1]
    fireEvent.click(copy)
    await waitFor(()=>expect(exec).toHaveBeenCalledWith('copy'))
    expect(copied).toBe('<img src=x onerror=alert(1)>')
    await waitFor(()=>expect(copy.getAttribute('data-copied')).toBe('true'))
    expect(document.querySelectorAll('textarea').length).toBe(1) // the helper textarea is removed, only the composer is left
    expect(document.getElementById('status')!.textContent).toContain('Copied the full reply')
  } finally {
    delete (document as { execCommand?: unknown }).execCommand
  }
})
it('keeps the voice overlay TTS element control-free and inline-playable',async()=>{
  await setup()
  const voiceAudio=document.getElementById('voice-audio') as HTMLAudioElement
  // iOS drew native controls over the voice UI (above Voice Settings): the
  // attribute must stay gone, the element hidden, and playback inline.
  expect(voiceAudio.hasAttribute('controls')).toBe(false)
  expect(voiceAudio.controls).toBe(false)
  expect(voiceAudio.hidden).toBe(true)
  expect(voiceAudio.hasAttribute('playsinline')).toBe(true)
  expect(voiceAudio.getAttribute('webkit-playsinline')).toBe('')
})

it('renders pending approvals from the snapshot and answers with the decision only', async () => {
  const pending = {
    requestId: 'req-1',
    status: 'pending',
    uiPayload: { type: 'user_exec_approval', command: 'git commit -m x' },
    expiresAt: Date.now() + 600000,
  }
  let approvals = [pending]
  const { fetch } = await setup(async (url) =>
    ({
      id: 'existing-chat',
      revision: 1,
      generating: false,
      waitingForApproval: approvals.length > 0,
      messages: [],
      approvals,
      ...(url.includes('?') ? {} : {}),
    }) as unknown as ChatSnapshot
  )
  const bar = document.getElementById('approvals-bar')!
  await waitFor(() => expect(bar.hidden).toBe(false))
  expect(bar.textContent).toContain('git commit -m x')
  const approve = Array.from(bar.querySelectorAll('button')).find((b) => b.textContent === 'Approve')!
  approvals = []
  fireEvent.click(approve)
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/chats/existing-chat/approvals/req-1',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ decision: 'approve' }),
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      })
    )
  )
  await waitFor(() => expect(document.getElementById('approvals-bar')!.hidden).toBe(true))
})

it('subscribes with the last seen seq and tracks replay, resync and live events', async () => {
  let reads = 0
  const { sockets, timers } = await setup(async () => {
    reads += 1
    return { id: 'existing-chat', revision: reads, generating: false, messages: [] } as unknown as ChatSnapshot
  })
  const first = sockets[0]
  first.onopen!()
  expect(first.send).toHaveBeenCalledWith(
    JSON.stringify({ type: 'subscribe', chatId: 'existing-chat', view: 'web', visible: true })
  )
  const beforeEvent = reads
  first.onmessage!({
    data: JSON.stringify({
      type: 'events.event',
      event: { sessionId: 'existing-chat', seq: 7, revision: 1, type: 'approval', payload: {} },
    }),
  })
  await waitFor(() => expect(reads).toBeGreaterThan(beforeEvent))
  // Reconnect resumes from the last seen sequence.
  first.onclose!()
  await timers[timers.length - 1]()
  await waitFor(() => expect(sockets.length).toBe(2))
  const second = sockets[1]
  second.onopen!()
  expect(second.send).toHaveBeenCalledWith(
    JSON.stringify({ type: 'subscribe', chatId: 'existing-chat', view: 'web', visible: true, sinceSeq: 7 })
  )
  // A replay replays buffered events; a resync clears the position and rereads.
  const beforeReplay = reads
  second.onmessage!({
    data: JSON.stringify({
      type: 'events.replay',
      events: [{ sessionId: 'existing-chat', seq: 9, revision: 2, type: 'approval', payload: {} }],
    }),
  })
  await waitFor(() => expect(reads).toBeGreaterThan(beforeReplay))
  second.onopen!()
  expect(second.send).toHaveBeenLastCalledWith(
    JSON.stringify({ type: 'subscribe', chatId: 'existing-chat', view: 'web', visible: true, sinceSeq: 9 })
  )
  second.onmessage!({ data: JSON.stringify({ type: 'events.resync' }) })
  second.onopen!()
  expect(second.send).toHaveBeenLastCalledWith(
    JSON.stringify({ type: 'subscribe', chatId: 'existing-chat', view: 'web', visible: true })
  )
})
