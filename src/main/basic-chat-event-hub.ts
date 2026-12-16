/**
 * Slice 7j: bounded in-memory replay of main-host run events for HTTP/phone
 * subscribers. Events are hints over durable state: a reconnecting subscriber
 * either replays the retained suffix or is told to resync from a fresh read.
 * PTC tool progress is ephemeral observation and is never stored or replayed.
 */

export type BasicChatHubEventType = 'run' | 'approval' | 'judge' | 'queue' | 'compaction' | 'tool-progress'

export interface BasicChatHubEvent {
  sessionId: string
  /** Monotonic per-hub sequence; null for ephemeral (non-replayable) events. */
  seq: number | null
  /** Durable session revision when known. */
  revision: number | null
  type: BasicChatHubEventType
  payload: unknown
}

export type BasicChatReplayResult =
  | { kind: 'replay'; events: BasicChatHubEvent[] }
  | { kind: 'resync' }

export const BASIC_CHAT_EVENT_RING_SIZE = 256

export class BasicChatEventHub {
  private seq = 0
  private readonly rings = new Map<string, BasicChatHubEvent[]>()
  private readonly lastSeqBySession = new Map<string, number>()
  private readonly evicted = new Set<string>()
  private readonly listeners = new Set<(event: BasicChatHubEvent) => void>()

  /** Records a replayable event and fans it out live. */
  emit(
    sessionId: string,
    type: Exclude<BasicChatHubEventType, 'tool-progress'>,
    payload: unknown,
    revision: number | null = null
  ): BasicChatHubEvent {
    this.seq += 1
    const event = { sessionId, seq: this.seq, revision, type, payload }
    const ring = this.rings.get(sessionId) ?? []
    ring.push(event)
    if (ring.length > BASIC_CHAT_EVENT_RING_SIZE) {
      ring.splice(0, ring.length - BASIC_CHAT_EVENT_RING_SIZE)
      this.evicted.add(sessionId)
    }
    this.rings.set(sessionId, ring)
    this.lastSeqBySession.set(sessionId, event.seq)
    this.broadcast(event)
    return event
  }

  /** Live-only observation: no sequence number, never stored or replayed. */
  emitEphemeral(sessionId: string, type: BasicChatHubEventType, payload: unknown): void {
    this.broadcast({ sessionId, seq: null, revision: null, type, payload })
  }

  subscribe(listener: (event: BasicChatHubEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Replay for a subscriber resuming after `sinceSeq`: the retained events in
   * order when the whole missed suffix is still buffered, otherwise resync.
   * An unknown position (a number this hub never issued, including a client
   * from before a restart where the sequence reset) also requests a resync.
   */
  replay(sessionId: string, sinceSeq: number): BasicChatReplayResult {
    const ring = this.rings.get(sessionId) ?? []
    const last = this.lastSeqBySession.get(sessionId) ?? 0
    if (sinceSeq > last) return { kind: 'resync' }
    if (sinceSeq === last) return { kind: 'replay', events: [] }
    if (ring.length === 0) return { kind: 'resync' }
    // While nothing left the ring, any earlier position is recoverable from
    // the full retained list. Once events were evicted, only a position still
    // inside the retained window can be replayed; anything older resyncs.
    if (this.evicted.has(sessionId) && sinceSeq < (ring[0].seq ?? 0)) return { kind: 'resync' }
    return { kind: 'replay', events: ring.filter((event) => (event.seq ?? 0) > sinceSeq) }
  }

  private broadcast(event: BasicChatHubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A failing subscriber must not break the run or other subscribers.
      }
    }
  }
}

// One process-wide hub installed with the main-host gateway; the HTTP server
// subscribes to it for WebSocket fan-out.
let mainHub: BasicChatEventHub | undefined

export function setMainBasicChatEventHub(hub: BasicChatEventHub | undefined): void {
  mainHub = hub
}

export function getMainBasicChatEventHub(): BasicChatEventHub | undefined {
  return mainHub
}
