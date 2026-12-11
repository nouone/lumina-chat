// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getModelImageSettings, imageSettingsStore } from './imageSettingsStore'

describe('imageSettingsStore', () => {
  beforeEach(() => {
    localStorage.clear()
    imageSettingsStore.setState({ settings: {} })
  })

  it('persists settings per provider and model independently', () => {
    imageSettingsStore.getState().setModelSettings('local-sd', 'sd-cpp-local', { values: { seed: 42 } })
    imageSettingsStore.getState().setModelSettings('openai', 'gpt-image-1', { values: { batchCount: 2 } })

    expect(getModelImageSettings('local-sd', 'sd-cpp-local')).toEqual({ values: { seed: 42 } })
    expect(getModelImageSettings('openai', 'gpt-image-1')).toEqual({ values: { batchCount: 2 } })
    expect(JSON.parse(localStorage.getItem('wao.image-settings') ?? '{}')).toEqual({
      'local-sd::sd-cpp-local': { values: { seed: 42 } },
      'openai::gpt-image-1': { values: { batchCount: 2 } },
    })
  })

  it('merges patches and stores the aspect ratio separately', () => {
    imageSettingsStore.getState().setModelSettings('p', 'm', { values: { seed: 1 } })
    imageSettingsStore.getState().setModelSettings('p', 'm', { aspectRatio: '16:9' })
    expect(getModelImageSettings('p', 'm')).toEqual({ values: { seed: 1 }, aspectRatio: '16:9' })
  })

  it('reset removes the persisted entry', () => {
    imageSettingsStore.getState().setModelSettings('p', 'm', { values: { seed: 1 } })
    imageSettingsStore.getState().resetModelSettings('p', 'm')
    expect(getModelImageSettings('p', 'm')).toBeUndefined()
    expect(JSON.parse(localStorage.getItem('wao.image-settings') ?? 'null')).toEqual({})
  })

  it('tolerates a corrupted storage payload on load', async () => {
    localStorage.setItem('wao.image-settings', '{not json')
    vi.resetModules()
    const fresh = await import('./imageSettingsStore')
    expect(fresh.getModelImageSettings('p', 'm')).toBeUndefined()
  })

  it('restores per-model settings after a reload (fresh module instance)', async () => {
    imageSettingsStore
      .getState()
      .setModelSettings('local-sd', 'sd-cpp-local', {
        values: { seed: 42, sampleSteps: 20, width: 1216, height: 832, aspectRatio: '3:2' },
      })
    vi.resetModules()
    const fresh = await import('./imageSettingsStore')
    expect(fresh.getModelImageSettings('local-sd', 'sd-cpp-local')).toEqual({
      values: { seed: 42, sampleSteps: 20, width: 1216, height: 832, aspectRatio: '3:2' },
    })
    // A different model pair is untouched by the restore.
    expect(fresh.getModelImageSettings('local-sd', 'other-model')).toBeUndefined()
  })
})