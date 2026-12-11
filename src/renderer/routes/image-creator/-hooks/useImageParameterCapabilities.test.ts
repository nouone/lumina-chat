/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ provider: string; modelId: string; resolve: (detected?: unknown) => void }>,
}))

vi.mock('@/packages/image-progress', () => ({
  imageProgressSupport: {
    detect: (model: { provider: string; modelId: string }) =>
      new Promise((resolve) => {
        mocks.calls.push({ ...model, resolve: resolve as (detected?: unknown) => void })
      }),
  },
}))

import { useImageParameterCapabilities } from './useImageParameterCapabilities'

const detectedWith = (sampler: string) => ({
  nativeJobs: true,
  samplers: [sampler],
  limits: { minWidth: 64, maxWidth: 4096, minHeight: 64, maxHeight: 4096, maxBatchCount: 8 },
  sizeMultiple: 8,
})

function render(provider: string, modelId: string) {
  return renderHook(
    (props: { provider: string; modelId: string }) =>
      useImageParameterCapabilities(props.provider, props.modelId, true),
    { initialProps: { provider, modelId } }
  )
}

describe('useImageParameterCapabilities pair filtering', () => {
  beforeEach(() => {
    mocks.calls.length = 0
  })

  it('does not expose the previous pair\'s resolution while the new pair re-detects', async () => {
    const hook = render('local-sd', 'sd-a')
    await waitFor(() => expect(mocks.calls).toHaveLength(1))
    act(() => mocks.calls[0].resolve(detectedWith('euler')))
    await waitFor(() => expect(hook.result.current).toBeDefined())
    expect(hook.result.current?.providerKind).toBe('sdcpp')

    // Switch to another model: a new detection starts. Until it resolves, the
    // hook must NOT hand back the previous model's resolution (stale defaults).
    act(() => hook.rerender({ provider: 'local-sd', modelId: 'sd-b' }))
    await waitFor(() => expect(mocks.calls).toHaveLength(2))
    expect(hook.result.current).toBeUndefined()

    act(() => mocks.calls[1].resolve(detectedWith('dpm++2m')))
    await waitFor(() => expect(hook.result.current).toBeDefined())
    expect(hook.result.current?.providerKind).toBe('sdcpp')
    const sampler = hook.result.current?.definitions.find((d) => d.key === 'sampler')
    expect(sampler?.values).toEqual(['dpm++2m'])
  })
})