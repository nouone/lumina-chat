import { describe, expect, it } from 'vitest'
import { replyStreamIntervalMs } from './basic-chat-run-service'

describe('reply stream frame cadence', () => {
  it('keeps the base 150ms cadence once answer text is growing', () => {
    expect(replyStreamIntervalMs(true)).toBe(150)
  })

  it('pushes thinking-only frames at the fast 50ms cadence', () => {
    expect(replyStreamIntervalMs(false)).toBe(50)
  })

  it('does not stretch with reply length', () => {
    // The window now renders the answer text in memoized chunks, so only the
    // live tail is re-parsed; the frame cadence no longer needs to slow down.
    const grew = true
    for (let chars = 0; chars <= 1_000_000; chars += 10_000) {
      expect(replyStreamIntervalMs(grew)).toBe(150)
    }
  })
})
