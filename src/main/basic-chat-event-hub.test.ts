import { describe, expect, it } from 'vitest'
import { BASIC_CHAT_EVENT_RING_SIZE, BasicChatEventHub } from './basic-chat-event-hub'

describe('main-host event hub (Slice 7j)', () => {
  it('assigns ordered sequences and replays only the missing suffix for a session', () => {
    const hub = new BasicChatEventHub()
    hub.emit('a', 'approval', { n: 1 })
    hub.emit('b', 'run', { n: 2 })
    hub.emit('a', 'run', { n: 3 })
    hub.emit('a', 'judge', { n: 4 })
    const replay = hub.replay('a', 1)
    if (replay.kind !== 'replay') throw new Error('Expected a replay')
    expect(replay.events.map((event) => event.seq)).toEqual([3, 4])
    expect(replay.events.map((event) => event.type)).toEqual(['run', 'judge'])
    expect(hub.replay('a', 4)).toEqual({ kind: 'replay', events: [] })
    expect(hub.replay('a', 0).kind).toBe('replay')
  })

  it('resyncs on an unknown or future position, including after a restart resets the sequence', () => {
    const hub = new BasicChatEventHub()
    hub.emit('a', 'run', { n: 1 })
    expect(hub.replay('a', 99)).toEqual({ kind: 'resync' })
    const restarted = new BasicChatEventHub()
    restarted.emit('a', 'run', { n: 1 })
    expect(restarted.replay('a', 5)).toEqual({ kind: 'resync' })
  })

  it('resyncs when the requested position was evicted from the bounded ring', () => {
    const hub = new BasicChatEventHub()
    const first = hub.emit('a', 'run', { n: 0 })
    for (let i = 1; i <= BASIC_CHAT_EVENT_RING_SIZE; i++) hub.emit('a', 'run', { n: i })
    expect(hub.replay('a', first.seq!)).toEqual({ kind: 'resync' })
    const retained = hub.replay('a', first.seq! + 1)
    if (retained.kind !== 'replay') throw new Error('Expected a replay')
    expect(retained.events).toHaveLength(BASIC_CHAT_EVENT_RING_SIZE - 1)
  })

  it('fans out live events and never stores or replays ephemeral progress', () => {
    const hub = new BasicChatEventHub()
    const seen: Array<{ seq: number | null; type: string }> = []
    hub.subscribe((event) => seen.push({ seq: event.seq, type: event.type }))
    hub.emit('a', 'run', {})
    hub.emitEphemeral('a', 'tool-progress', { operations: 1 })
    expect(seen).toEqual([
      { seq: 1, type: 'run' },
      { seq: null, type: 'tool-progress' },
    ])
    expect(hub.replay('a', 1)).toEqual({ kind: 'replay', events: [] })
  })
})
