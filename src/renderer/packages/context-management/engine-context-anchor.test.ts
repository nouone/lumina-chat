import { describe, expect, it, vi } from 'vitest'

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { sessions: { readSessionTranscriptWindow: vi.fn() } },
}))
import { calibrateContextTokens, findEngineContextAnchor } from './engine-context-anchor'
import { estimateMessageToolCallTokens } from '@shared/context/tool-tokens'
import { estimateTokensForTokenizerType } from '@shared/token-estimation/tokenizer'
import { getMessageText } from '@shared/utils/message'
import type { Message } from '@shared/types'

const msg = (role: string, text: string, extra: Partial<Message> = {}): Message =>
  ({ id: `${role}-${text.length}`, role, contentParts: [{ type: 'text', text }], ...extra }) as Message

const genMsg = (
  id: string,
  parts: Message['contentParts'],
  usage: Message['usage'],
  extra: Partial<Message> = {}
): Message => ({ id, role: 'assistant', contentParts: parts, generating: true, usage, ...extra }) as Message

const LONG_TEXT = 'x '.repeat(400)

describe('findEngineContextAnchor', () => {
  it('picks the last completed assistant reply with an engine prompt measurement', () => {
    const messages = [
      msg('user', 'q1'),
      msg('assistant', 'a1', { usage: { inputTokens: 1000 } }),
      msg('user', 'q2'),
      msg('assistant', 'a2', { usage: { inputTokens: 2000 } }),
      msg('user', 'q3'),
    ]
    const anchor = findEngineContextAnchor(messages, 'm1')
    expect(anchor?.index).toBe(3)
    expect(anchor?.inputTokens).toBe(2000)
  })

  it('skips generating replies without a step measurement, missing usage and other-model replies', () => {
    const messages = [
      msg('assistant', 'old', { usage: { inputTokens: 900 }, modelId: 'other-model' }),
      msg('assistant', 'mid', { usage: { inputTokens: 1500 }, generating: true }),
      msg('assistant', 'plain', {}),
      msg('assistant', 'good', { usage: { inputTokens: 3000 }, modelId: 'm1' }),
    ]
    const anchor = findEngineContextAnchor(messages, 'm1')
    expect(anchor?.index).toBe(3)
    expect(anchor?.inputTokens).toBe(3000)
  })

  it('anchors on the step measurement of a still-generating agent reply', () => {
    // A live agent run publishes lastStepInputTokens after every step; the
    // badge must anchor on it mid-run instead of the text-only estimate, and
    // a stale loop total on an older reply must not win.
    const messages = [
      msg('assistant', 'done', { usage: { inputTokens: 90000, lastStepInputTokens: 88000 } }),
      genMsg(
        'live',
        [
          { type: 'text', text: 'working', stepIndex: 0 },
          { type: 'tool-call', state: 'result', toolCallId: 't1', toolName: 'read_file', args: {}, result: 'ok', stepIndex: 0 },
        ],
        { inputTokens: 70000, lastStepInputTokens: 141000, lastStepNumber: 0 }
      ),
    ]
    const anchor = findEngineContextAnchor(messages, 'm1')
    expect(anchor?.index).toBe(1)
    expect(anchor?.inputTokens).toBe(141000)
    expect(anchor?.measuredBy).toBe('last-step')
  })

  it('prefers the last-step prompt over the multi-step loop total', () => {
    // Work Mode replies store inputTokens as the sum across steps (field:
    // 4.13M stored where the monitor showed 377K); the anchor must use the
    // final step's size when the reply carries one.
    const messages = [
      msg('assistant', 'worky', { usage: { inputTokens: 4132732, lastStepInputTokens: 377021 } }),
    ]
    const anchor = findEngineContextAnchor(messages, 'm1')
    expect(anchor?.inputTokens).toBe(377021)
  })

  it('returns null when nothing is measured', () => {
    expect(findEngineContextAnchor([msg('user', 'q'), msg('assistant', 'a')], 'm1')).toBeNull()
  })
})

describe('calibrateContextTokens', () => {
  it('anchors on the engine number and only estimates the tail after it', () => {
    const anchorMsg = msg('assistant', LONG_TEXT, { usage: { inputTokens: 10000 } })
    const messages = [msg('user', 'older question that the anchor already includes'), anchorMsg, msg('user', 'new') ]
    const result = calibrateContextTokens({
      messages,
      model: { provider: 'custom-strata', modelId: 'qwen' },
      anchor: { index: 1, inputTokens: 10000 },
      estimatedTokens: 13000,
      pendingTokens: 50,
    })
    expect(result.calibrated).toBe(true)
    // The anchor's own text plus the new user turn are added on top of the
    // engine measurement; the older history is NOT re-estimated. The raw
    // estimate (13000) overshoots the whole history by the tokenizer gap.
    expect(result.tokens).toBeGreaterThan(10000)
    expect(result.tokens).toBeLessThan(13000)
    // The tail (anchor text + short new turn + draft) is small next to the
    // engine measurement, so the calibrated total stays near 10000.
    expect(result.tokens).toBeLessThan(10000 + 1200)
  })

  it('falls back to the raw estimate without an anchor', () => {
    const result = calibrateContextTokens({
      messages: [msg('user', 'q')],
      anchor: null,
      estimatedTokens: 777,
    })
    expect(result).toEqual({ tokens: 777, calibrated: false })
  })

  it('rejects a cumulative engine measurement (anchor far above the estimate)', () => {
    // Field case: lamina's running-total usage recorded 2.9M "prompt tokens"
    // on a chat whose real context estimate was ~333K; trusting it made the
    // badge read 1110%. The AI SDK sums usage across agent-loop steps, so
    // sums sit at 2x+ the estimate while tokenizer disagreement is ~1.5x
    // at most - the ratio is the discriminator, not the window.
    const messages = [msg('assistant', LONG_TEXT, { usage: { inputTokens: 2909841 } })]
    const result = calibrateContextTokens({
      messages,
      model: { provider: 'custom-strata', modelId: 'qwen' },
      anchor: { index: 0, inputTokens: 2909841 },
      estimatedTokens: 333000,
    })
    expect(result).toEqual({ tokens: 333000, calibrated: false })
  })

  it('accepts a genuine large prompt at the window edge (521K field case)', () => {
    // The window-cap guard used to reject these: a Work Mode chat grew past
    // a 524K window, the engine honestly measured 521K+, and the badge fell
    // back to the estimate and read "wrong" while benchmarking. A measurement
    // consistent with the estimate is real regardless of the window.
    const messages = [msg('assistant', LONG_TEXT, { usage: { inputTokens: 521000 } })]
    const result = calibrateContextTokens({
      messages,
      model: { provider: 'custom-strata', modelId: 'qwen' },
      anchor: { index: 0, inputTokens: 521000 },
      estimatedTokens: 520000,
    })
    expect(result.calibrated).toBe(true)
    expect(result.tokens).toBeGreaterThanOrEqual(521000)
  })

  it('trusts a last-step measurement far above a small text-only estimate (the 788K field case)', () => {
    // Field case: the badge estimated 141K from visible text while the engine
    // rejected the real 788,159-token prompt against a 787,288 window. The
    // estimate under-counts tool weight; a last-step measurement is one
    // request's prompt by construction, so the 1.5x loop-total guard must not
    // reject it.
    const anchorMsg = genMsg(
      'live',
      [{ type: 'text', text: 'working', stepIndex: 0 }],
      { inputTokens: 700000, lastStepInputTokens: 788159, lastStepNumber: 0 }
    )
    const result = calibrateContextTokens({
      messages: [msg('user', 'q'), anchorMsg],
      model: { provider: 'custom-strata', modelId: 'qwen' },
      anchor: { index: 1, inputTokens: 788159, measuredBy: 'last-step' },
      estimatedTokens: 141000,
    })
    expect(result.calibrated).toBe(true)
    expect(result.tokens).toBeGreaterThanOrEqual(788159)
  })

  it('counts only the parts after the measured step of a generating anchor', () => {
    // The engine measured request 1's prompt (lastStepNumber: 1). Request 1's
    // prompt already contained step 0's bulky output, so the tail above it is
    // only step 1's parts. A legacy row without the step number counts the
    // whole message instead, which is strictly larger.
    const bulkyStep0 = 'x'.repeat(8000)
    const anchorMsg = genMsg(
      'live',
      [
        { type: 'text', text: bulkyStep0, stepIndex: 0 },
        { type: 'tool-call', state: 'result', toolCallId: 't1', toolName: 'read_file', args: {}, result: 'ok', stepIndex: 0 },
        { type: 'text', text: 'continuing', stepIndex: 1 },
        { type: 'tool-call', state: 'result', toolCallId: 't2', toolName: 'read_file', args: {}, result: 'ok', stepIndex: 1 },
      ],
      { lastStepInputTokens: 5000, lastStepNumber: 1 }
    )
    const measuredStep = calibrateContextTokens({
      messages: [anchorMsg],
      anchor: { index: 0, inputTokens: 5000, measuredBy: 'last-step' },
      estimatedTokens: 4800,
    })
    // Without the step number the whole message would count (legacy rows).
    const withoutStep = calibrateContextTokens({
      messages: [{ ...anchorMsg, usage: { lastStepInputTokens: 5000 } }],
      anchor: { index: 0, inputTokens: 5000, measuredBy: 'last-step' },
      estimatedTokens: 4800,
    })
    expect(measuredStep.tokens).toBeLessThan(withoutStep.tokens)
    expect(measuredStep.tokens).toBeGreaterThanOrEqual(5000)
    // The measured step keeps only the small step-1 tail on top of the
    // measurement, never the bulky step-0 text already inside the prompt.
    expect(measuredStep.tokens).toBeLessThan(5000 + 40)
  })

  it('never reports below the engine measurement itself', () => {
    const messages = [msg('assistant', 'tiny', { usage: { inputTokens: 5000 } })]
    const result = calibrateContextTokens({
      messages,
      model: { provider: 'custom-strata', modelId: 'qwen' },
      anchor: { index: 0, inputTokens: 5000 },
      // A plausible under-estimate (not an order of magnitude off) is
      // corrected upward to the measurement plus the reply's own tail.
      estimatedTokens: 4500,
    })
    expect(result.calibrated).toBe(true)
    expect(result.tokens).toBeGreaterThanOrEqual(5000)
    expect(result.tokens).toBeLessThan(5010)
  })
})
