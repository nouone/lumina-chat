// @vitest-environment jsdom

import type { BasicChatCompactionMirrorEvent, BasicChatCompactionRun } from '@shared/basic-chat-runs'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useCompactionProjection } from './useCompactionProjection'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('reconstructs progress on mount and does not let a late read replace a live event', async () => {
  const run: BasicChatCompactionRun = {
    id: 'run',
    updatedAt: 1,
    status: 'running',
    streamingText: 'partial',
    error: null,
    summaryMessageId: null,
  }
  let push!: (event: BasicChatCompactionMirrorEvent) => void
  const unsubscribe = vi.fn()
  const invoke = vi.fn().mockResolvedValue({ compaction: run })
  vi.stubGlobal('electronAPI', {
    mainInferenceScheduling: true,
    invoke,
    onBasicChatCompactionMirror: (callback: typeof push) => {
      push = callback
      return unsubscribe
    },
  })
  const first = renderHook(() => useCompactionProjection('s'))
  await waitFor(() => expect(first.result.current.state).toEqual(run))
  first.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()

  let resolve!: (value: unknown) => void
  invoke.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const second = renderHook(() => useCompactionProjection('s'))
  await act(async () => {
    push({ sessionId: 's', compaction: { ...run, status: 'completed', summaryMessageId: 'summary' } })
    resolve({ compaction: run })
  })
  expect(second.result.current.state.status).toBe('completed')
  act(() => second.result.current.dismiss())
  expect(second.result.current.state.status).toBe('idle')
  act(() => push({ sessionId: 's', compaction: { ...run, id: 'next' } }))
  expect(second.result.current.state.status).toBe('running')
})
