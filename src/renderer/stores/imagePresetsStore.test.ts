// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { loadUserPresets, saveUserPreset } from './imagePresetsStore'

describe('imagePresetsStore', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('starts empty and round-trips saved presets', () => {
    expect(loadUserPresets()).toEqual([])
    saveUserPreset('My preset', { sampleSteps: 30, seed: 42 })
    expect(loadUserPresets()).toEqual([{ name: 'My preset', values: { sampleSteps: 30, seed: 42 } }])
  })

  it('replaces a preset with the same name', () => {
    saveUserPreset('x', { sampleSteps: 10 })
    saveUserPreset('x', { sampleSteps: 20 })
    expect(loadUserPresets()).toEqual([{ name: 'x', values: { sampleSteps: 20 } }])
  })

  it('tolerates corrupted storage', () => {
    localStorage.setItem('wao.image-presets', '{not json')
    expect(loadUserPresets()).toEqual([])
    localStorage.setItem('wao.image-presets', '[1, "two", {"name":"ok","values":{"seed":1}}, {"name":5}]')
    expect(loadUserPresets()).toEqual([{ name: 'ok', values: { seed: 1 } }])
  })
})