import assert from 'node:assert/strict'
import { buildCompactionHandoff } from '@shared/context/compaction-handoff'
import type { MessageContentParts } from '@shared/types'
import type { ModelMessage } from 'ai'
import { describe, it } from 'vitest'
import { getCompactionBudget } from '../application/token-estimation/math'
import {
  MidRunCompactionController,
  type MeasuredStepTokens,
  type MidRunCompactionOptions,
} from './MidRunCompactionController'
import { collectToolCallIds, estimateModelMessagesTokens } from './mid-run-compaction'

function round(id: string, chars = 20_000): ModelMessage[] {
  return [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'read_file', input: {} }] },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'read_file',
          output: { type: 'text', value: 'x'.repeat(chars) },
        },
      ],
    },
  ]
}

/** Default 0.5625 keeps the trigger the controller tests were calibrated
 * against (57.6K on a 100K window, 9,216 on 16K, 112 on 200): under the
 * full-window trigger formula that is 0.5625 of the window, not 0.75 of the
 * post-reservation usable. The formula itself is covered in math.test.ts. */
function harness(contextWindow = 102_400, language?: string, threshold = 0.5625, extra: Partial<MidRunCompactionOptions> = {}) {
  const abort = new AbortController()
  const source: ModelMessage[] = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'task' },
  ]
  let parts: MessageContentParts = []
  let currentId = 'assistant-0'
  let prefixId = ''
  let compactions = 0
  let splitCount = 0
  let fail: 'throw' | 'false' | 'boundary' | 'busy' | 'stale_path' | undefined
  let declineSplit = false
  const controller = new MidRunCompactionController({
    budget: getCompactionBudget(contextWindow, { compactionThreshold: threshold }),
    ...extra,
    language,
    signal: abort.signal,
    getTargetMessageId: () => currentId,
    getContentParts: () => parts,
    splitPrefix: async (prefix, tail) => {
      if (declineSplit) return false
      assert.ok(prefix.length)
      assert.ok(tail.length)
      prefixId = currentId
      currentId = `assistant-${++splitCount}`
      parts = tail
      return true
    },
    compact: async (request) => {
      compactions += 1
      if (fail === 'busy' || fail === 'stale_path') return { status: 'skipped', reason: fail }
      if (fail === 'throw') throw new Error('summary unavailable')
      if (fail === 'false')
        return { status: 'failed', failure: { code: 'summary_failed', message: 'summary unavailable' } }
      return {
        status: 'compacted',
        revision: 1,
        summaryMessageId: `summary-${compactions}`,
        summary: `summary-${compactions}`,
        coverage: {
          ...request,
          retainedToolCallId: fail === 'boundary' ? 'wrong' : request.retainedToolCallId,
          boundaryMessageId: prefixId || 'user',
        },
      }
    },
  })
  return {
    controller,
    abort,
    source,
    get compactions() {
      return compactions
    },
    get splitCount() {
      return splitCount
    },
    setFailure(value: typeof fail) {
      fail = value
    },
    decline() {
      declineSplit = true
    },
    append(id: string, chars?: number) {
      source.push(...round(id, chars))
      parts.push({
        type: 'tool-call',
        state: 'result',
        toolCallId: id,
        toolName: 'read_file',
        args: {},
        result: 'done',
      })
    },
  }
}

describe('MidRunCompactionController', () => {
  it('rejects a mismatched coverage receipt even when every current tool call stays in the tail', async () => {
    const h = harness(200, undefined, 0.75)
    h.source[1] = { role: 'user', content: 'history '.repeat(1000) }
    h.append('current-tool', 10)
    h.setFailure('boundary')
    assert.equal(await h.controller.prepareStep(h.source, 1), h.source)
    assert.equal(h.splitCount, 0)
    assert.equal(h.compactions, 1)
  })

  for (const reason of ['busy'] as const) {
    it(`keeps later compaction available after ${reason}`, async () => {
      const h = harness(200, undefined, 0.75)
      h.source[1] = { role: 'user', content: 'history '.repeat(1000) }
      h.append('current-tool', 10)
      h.setFailure(reason)
      assert.equal(await h.controller.prepareStep(h.source, 1), h.source)
      h.setFailure(undefined)
      const rewritten = await h.controller.prepareStep(h.source, 2)
      assert.equal(h.compactions, 2)
      assert.deepEqual(rewritten[1], { role: 'user', content: buildCompactionHandoff('summary-2', 'resume').text })
    })
  }

  it('resumes the task in the session language before the retained tool rounds', async () => {
    const h = harness(200, 'zh-Hans', 0.75)
    h.source[1] = { role: 'user', content: 'history '.repeat(1000) }
    h.append('current-tool', 10)
    const rewritten = await h.controller.prepareStep(h.source, 1)
    assert.deepEqual(
      rewritten.map((message) => message.role),
      ['system', 'user', 'assistant', 'tool']
    )
    assert.deepEqual(rewritten[1], {
      role: 'user',
      content: buildCompactionHandoff('summary-1', 'resume', 'zh-Hans').text,
    })
    assert.match(String(rewritten[1].content), /continue the unfinished task/)
  })

  it('stops planning after the generation path becomes stale', async () => {
    const h = harness(200, undefined, 0.75)
    h.source[1] = { role: 'user', content: 'history '.repeat(1000) }
    h.append('current-tool', 10)
    h.setFailure('stale_path')
    await h.controller.prepareStep(h.source, 1)
    await h.controller.prepareStep(h.source, 2)
    assert.equal(h.compactions, 1)
  })

  it('recompacts a growing 64-step run instead of making success terminal', async () => {
    const h = harness()
    const measurements: number[] = []
    for (let step = 1; step <= 64; step += 1) {
      h.append(`t${step}`)
      const effective = await h.controller.prepareStep(h.source, step)
      const tokens = estimateModelMessagesTokens(effective)
      measurements.push(tokens)
      assert.ok(tokens <= 57_600, `step ${step} grew to ${tokens} tokens`) // trigger 0.5625 x 102,400
      assert.ok(collectToolCallIds(effective).has(`t${step}`), 'the newest result must survive')
    }
    assert.ok(h.compactions >= 3, `only compacted ${h.compactions} time(s)`)
    assert.equal(h.splitCount, h.compactions)
  })

  for (const failure of ['throw', 'false', 'boundary'] as const) {
    it(`retains the last successful rewrite after a later ${failure} failure`, async () => {
      const h = harness()
      let effective: ModelMessage[] = []
      for (let step = 1; step <= 12; step += 1) {
        h.append(`t${step}`)
        effective = await h.controller.prepareStep(h.source, step)
      }
      assert.equal(h.compactions, 1)
      assert.ok(!collectToolCallIds(effective).has('t1'))
      h.setFailure(failure)
      for (let step = 13; step <= 40; step += 1) {
        h.append(`t${step}`)
        effective = await h.controller.prepareStep(h.source, step)
        assert.ok(!collectToolCallIds(effective).has('t1'), 'must not resurrect the raw prefix')
        assert.deepEqual(effective[1], { role: 'user', content: buildCompactionHandoff('summary-1', 'resume').text })
      }
      assert.equal(h.compactions, 2, 'do not retry a failing summarizer every step')
    })
  }

  it('does not summarize or discard a prefix when its atomic split was declined', async () => {
    const h = harness()
    h.decline()
    for (let step = 1; step <= 12; step += 1) h.append(`t${step}`)
    assert.equal(await h.controller.prepareStep(h.source, 12), h.source)
    assert.equal(h.compactions, 0)
  })

  it('uses tool identity after an earlier synthetic image disappears', async () => {
    const h = harness()
    h.source.splice(2, 0, {
      role: 'user',
      content: [
        { type: 'text', text: '[Image from view_image tool: old.png]' },
        { type: 'image', image: 'bytes' },
      ],
    })
    for (let step = 1; step <= 12; step += 1) h.append(`t${step}`)
    const first = await h.controller.prepareStep(h.source, 12)
    h.source.splice(2, 1)
    const second = await h.controller.prepareStep(h.source, 13)
    assert.deepEqual(second, first)
    assert.equal(h.compactions, 1)
    assert.equal(second[2].role, 'assistant')
  })

  it('does not attempt compaction after cancellation', async () => {
    const h = harness()
    for (let step = 1; step <= 12; step += 1) h.append(`t${step}`)
    h.abort.abort()
    assert.equal(await h.controller.prepareStep(h.source, 12), h.source)
    assert.equal(h.compactions, 0)
    assert.equal(h.splitCount, 0)
  })

  it('does not compact the first provider request or a disabled run', async () => {
    const h = harness()
    for (let step = 1; step <= 12; step += 1) h.append(`t${step}`)
    assert.equal(await h.controller.prepareStep(h.source, 0), h.source)
    assert.equal(h.compactions, 0)
    const disabled = new MidRunCompactionController({
      budget: null,
      signal: h.abort.signal,
      getTargetMessageId: () => 'assistant',
      getContentParts: () => [],
      splitPrefix: async () => {
        throw new Error('must not split')
      },
      compact: async () => {
        throw new Error('must not compact')
      },
    })
    assert.equal(await disabled.prepareStep(h.source, 1), h.source)
  })

  it('waits for growth when fixed content keeps a compacted request above the threshold', async () => {
    const headroom: Array<{ tokens: number; thresholdTokens: number }> = []
    // 16K window at 0.5625 of the full window: 12,288 usable, trigger 9,216,
    // 1,843 growth between compactions (same numbers the test was tuned against).
    const h = harness(16_384, undefined, 0.5625, { onInsufficientHeadroom: (info) => headroom.push(info) })
    h.source[0] = { role: 'system', content: 'x'.repeat(37_000) }
    for (let step = 1; step <= 20; step += 1) {
      h.append(`t${step}`, 2_000)
      const effective = await h.controller.prepareStep(h.source, step)
      assert.ok(collectToolCallIds(effective).has(`t${step}`), 'the newest result must survive')
    }
    assert.ok(headroom.length > 0 && headroom.every((info) => info.tokens > info.thresholdTokens))
    // Each round adds ~500 tokens, so a compaction waits about four rounds instead of running every step.
    assert.ok(h.compactions >= 3 && h.compactions <= 6, `compacted ${h.compactions} times in 20 steps`)
  })

  it('counts request overhead such as tool definitions toward the threshold', async () => {
    // 0.5625 keeps the trigger at the original 9,216: six ~510-token rounds
    // (3,060) must stay under it, and 3,060 + 6,000 overhead must cross it.
    const withoutOverhead = harness(16_384, undefined, 0.5625)
    const withOverhead = harness(16_384, undefined, 0.5625, { getRequestOverheadTokens: async () => 6_000 })
    for (const h of [withoutOverhead, withOverhead]) {
      for (let step = 1; step <= 6; step += 1) h.append(`t${step}`, 2_000)
      await h.controller.prepareStep(h.source, 6)
    }
    assert.equal(withoutOverhead.compactions, 0)
    assert.equal(withOverhead.compactions, 1)
  })

  it('checks pressure against the engine-measured prompt, not the under-counting estimate', async () => {
    // The client estimate of every step stays far under the 9,216 trigger, but
    // the engine measured 9,500 real prompt tokens for step 1's request (the
    // estimate under-counts the wire weight). Step 2 must compact on the real
    // number instead of sailing into the provider's overflow rejection. The
    // bulky history gives the compaction a droppable prefix.
    let measured: MeasuredStepTokens | undefined
    const h = harness(16_384, undefined, 0.5625, { getMeasuredTokens: () => measured })
    h.source[1] = { role: 'user', content: 'history '.repeat(3000) }
    await h.controller.prepareStep(h.source, 1)
    measured = { stepNumber: 1, promptTokens: 9_500 }
    h.append('t1', 2_000)
    const effective = await h.controller.prepareStep(h.source, 2)
    assert.equal(h.compactions, 1)
    assert.ok(collectToolCallIds(effective).has('t1'), 'the newest result must survive')
  })

  it('carries the measured prompt forward with the estimated growth until the next measurement', async () => {
    // The engine measures one request per step; between measurements the
    // pressure keeps tracking: measured prompt + estimated growth since that
    // request's transcript. Without the carried baseline the trigger would
    // fall back to the raw estimate and miss the overflow.
    let measured: MeasuredStepTokens | undefined
    const h = harness(16_384, undefined, 0.5625, { getMeasuredTokens: () => measured })
    h.source[1] = { role: 'user', content: 'history '.repeat(1500) }
    // Step 0 sends the base transcript; the engine then measures its request.
    await h.controller.prepareStep(h.source, 0)
    measured = { stepNumber: 0, promptTokens: 8_000 }
    h.append('t1', 2_000)
    await h.controller.prepareStep(h.source, 1)
    h.append('t2', 2_000)
    await h.controller.prepareStep(h.source, 2)
    // Measured 8,000 + the ~510-token round added since the measured request.
    assert.equal(h.compactions, 0, 'growth under the threshold must not compact')
    h.append('t3', 2_000)
    h.append('t4', 2_000)
    // Growth pushed past the 9,216 trigger without a fresh measurement.
    await h.controller.prepareStep(h.source, 3)
    assert.equal(h.compactions, 1)
  })

  it('drops a stale measurement after a compaction rewrote the request', async () => {
    // A measurement describes the pre-compaction prompt. Once a compaction
    // committed, the carried baseline must reset: the next measurement
    // re-pairs with the rewritten request instead of stacking on the old one.
    let measured: MeasuredStepTokens | undefined
    const h = harness(16_384, undefined, 0.5625, { getMeasuredTokens: () => measured })
    h.source[1] = { role: 'user', content: 'history '.repeat(3000) }
    await h.controller.prepareStep(h.source, 1)
    measured = { stepNumber: 1, promptTokens: 9_500 }
    h.append('t1', 2_000)
    await h.controller.prepareStep(h.source, 2)
    assert.equal(h.compactions, 1)
    // The compaction reset the baseline. The next measurement of the rewritten
    // request (small) replaces it instead of being ignored as stale.
    measured = { stepNumber: 2, promptTokens: 3_000 }
    h.append('t2', 2_000)
    await h.controller.prepareStep(h.source, 3)
    // 3,000 + growth stays under 9,216: no second compaction from the stale 9,500.
    assert.equal(h.compactions, 1)
  })

  it('retains more of the recent run when a compaction has room below its target', async () => {
    const h = harness(16_384)
    for (let step = 1; step <= 20; step += 1) h.append(`t${step}`, 2_000)
    const effective = await h.controller.prepareStep(h.source, 20)
    assert.equal(h.compactions, 1)
    // Target 6,144 less the 1,228 summary allowance leaves room for nine ~510-token rounds.
    assert.ok(collectToolCallIds(effective).size >= 8, `kept ${collectToolCallIds(effective).size} rounds`)
    assert.ok(estimateModelMessagesTokens(effective) <= getCompactionBudget(16_384)!.targetTokens)
  })

  it('leaves the request below a low threshold instead of compacting to half the usable window', async () => {
    const headroom: Array<{ tokens: number; thresholdTokens: number }> = []
    const budget = getCompactionBudget(16_384, { compactionThreshold: 0.4 })!
    const h = harness(16_384, undefined, 0.4, { budget, onInsufficientHeadroom: (info) => headroom.push(info) })
    for (let step = 1; step <= 12; step += 1) h.append(`t${step}`, 2_000)
    const effective = await h.controller.prepareStep(h.source, 12)
    assert.equal(h.compactions, 1)
    // Half the usable window (6,144) would sit above the 4,915 trigger; the target follows the threshold down.
    assert.ok(estimateModelMessagesTokens(effective) <= (budget.thresholdTokens * 2) / 3)
    assert.deepEqual(headroom, [])
  })
})
