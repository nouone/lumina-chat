/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { getModelImageSettings, imageSettingsStore } from '@/stores/imageSettingsStore'
import type { ImageParameterValues } from '@shared/image-parameters'
import { usePersistedParameterValues } from './usePersistedParameterValues'

interface Props {
  provider: string
  model: string
  defaults?: ImageParameterValues
}

function render(props: Props) {
  return renderHook((current: Props) => usePersistedParameterValues(current.provider, current.model, current.defaults), {
    initialProps: props,
  })
}

describe('usePersistedParameterValues', () => {
  beforeEach(() => {
    localStorage.clear()
    imageSettingsStore.setState({ settings: {} })
  })

  it('persists edited values under the current provider::model pair', () => {
    const hook = render({ provider: 'local-sd', model: 'sd-a' })
    act(() => hook.result.current.setParamState((prev) => ({ ...prev, values: { seed: 42, sampleSteps: 20 } })))
    expect(getModelImageSettings('local-sd', 'sd-a')?.values).toEqual({ seed: 42, sampleSteps: 20 })
  })

  it('does not let the previous model\'s values clobber the new model\'s persisted settings on a switch', () => {
    imageSettingsStore.getState().setModelSettings('local-sd', 'sd-b', {
      values: { seed: 7, width: 1216, height: 832 },
    })
    // Faithful model-switch sequence: the capability hook is pair-tagged, so
    // during the switch commit the previous model's resolution is filtered out
    // (defaults undefined), and the new defaults arrive only when detection
    // settles for the new pair.
    const hook = render({ provider: 'local-sd', model: 'sd-a', defaults: { sampleSteps: 8 } })
    // User edits model A's settings.
    act(() => hook.result.current.setParamState((prev) => ({ ...prev, values: { sampleSteps: 8, seed: 42 } })))
    expect(getModelImageSettings('local-sd', 'sd-a')?.values).toEqual({ sampleSteps: 8, seed: 42 })

    act(() => hook.rerender({ provider: 'local-sd', model: 'sd-b', defaults: undefined }))
    act(() => hook.rerender({ provider: 'local-sd', model: 'sd-b', defaults: { sampleSteps: 20 } }))

    // B keeps its own persisted values; the panel shows B's settings.
    expect(getModelImageSettings('local-sd', 'sd-b')?.values).toEqual({
      sampleSteps: 20,
      seed: 7,
      width: 1216,
      height: 832,
    })
    expect(hook.result.current.paramState.values).toEqual({
      sampleSteps: 20,
      seed: 7,
      width: 1216,
      height: 832,
    })

    // Switch back to A: A's own settings are restored, untouched.
    act(() => hook.rerender({ provider: 'local-sd', model: 'sd-a', defaults: { sampleSteps: 8 } }))
    expect(hook.result.current.paramState.values).toEqual({ sampleSteps: 8, seed: 42 })
    expect(getModelImageSettings('local-sd', 'sd-a')?.values).toEqual({ sampleSteps: 8, seed: 42 })
  })

  it('applies documented defaults for a model without persisted settings', () => {
    const hook = render({ provider: 'openai', model: 'gpt-image-1', defaults: { batchCount: 1 } })
    expect(hook.result.current.paramState.values).toEqual({ batchCount: 1 })
    expect(getModelImageSettings('openai', 'gpt-image-1')?.values).toEqual({ batchCount: 1 })
  })

  it('does not write anything before a model is selected', () => {
    const hook = render({ provider: '', model: '' })
    act(() => hook.rerender({ provider: '', model: '' }))
    expect(JSON.parse(localStorage.getItem('wao.image-settings') ?? '{}')).toEqual({})
  })
})