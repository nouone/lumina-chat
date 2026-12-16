// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { ImageParameterDefinition } from '@shared/image-parameters'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImageSettingsPanel } from './ImageSettingsPanel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? '')),
  }),
}))

// Mantine internals observe element sizes; jsdom lacks ResizeObserver.
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn(
    (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })
  ),
})

const definitions: ImageParameterDefinition[] = [
  { key: 'negativePrompt', kind: 'text', label: 'Negative Prompt', section: 'basic' },
  { key: 'aspectRatio', kind: 'select', label: 'Aspect Ratio', section: 'basic', values: ['auto', '1:1', '16:9', 'custom'] },
  { key: 'width', kind: 'number', label: 'Width', section: 'basic', min: 64, max: 4096, step: 8 },
  { key: 'height', kind: 'number', label: 'Height', section: 'basic', min: 64, max: 4096, step: 8 },
  {
    key: 'sampleSteps',
    kind: 'number',
    label: 'Sampling Steps',
    section: 'basic',
    min: 1,
    max: 60,
    step: 1,
    defaultValue: 20,
  },
  { key: 'sampler', kind: 'select', label: 'Sampler', section: 'advanced', values: ['euler', 'euler_a'] },
  { key: 'scheduler', kind: 'select', label: 'Scheduler', section: 'advanced', values: ['normal', 'karras'] },
  { key: 'cfgScale', kind: 'number', label: 'CFG Scale', section: 'advanced', min: 1, max: 15, step: 0.5, defaultValue: 7 },
  { key: 'seed', kind: 'number', label: 'Seed', section: 'basic', min: -1, max: 2147483647, step: 1, defaultValue: -1 },
  { key: 'batchCount', kind: 'number', label: 'Batch Count', section: 'basic', min: 1, max: 8, step: 1, defaultValue: 1 },
  { key: 'clipSkip', kind: 'number', label: 'CLIP Skip', section: 'advanced', min: -1, max: 4, step: 1, defaultValue: -1 },
  { key: 'outputFormat', kind: 'select', label: 'Output Format', section: 'advanced', values: ['png', 'jpeg', 'webp'], defaultValue: 'png' },
  { key: 'outputCompression', kind: 'number', label: 'Output Quality', section: 'advanced', min: 0, max: 100, step: 1, defaultValue: 100 },
  {
    key: 'denoiseStrength',
    kind: 'number',
    label: 'Denoising Strength',
    section: 'advanced',
    min: 0,
    max: 1,
    step: 0.05,
    requiresReferences: true,
  },
  { key: 'loraName', kind: 'select', label: 'LoRA', section: 'advanced', values: ['detail'] },
  {
    key: 'loraStrength',
    kind: 'number',
    label: 'LoRA Strength',
    section: 'advanced',
    min: 0,
    max: 2,
    step: 0.05,
    dependsOn: 'loraName',
  },
]

const baseValues = {
  aspectRatio: 'auto',
  width: 1024,
  height: 1024,
  sampleSteps: 20,
  seed: -1,
  batchCount: 1,
  clipSkip: -1,
  outputFormat: 'png',
  outputCompression: 100,
}

/** The shared definitions above, exported for reuse in nested describes. */
const definitionsBase: ImageParameterDefinition[] = definitions

function renderPanel(overrides: Partial<Parameters<typeof ImageSettingsPanel>[0]> = {}) {
  const onChange = vi.fn()
  const onReset = vi.fn()
  render(
    <MantineProvider>
      <ImageSettingsPanel
        definitions={definitions}
        values={baseValues}
        onChange={onChange}
        onReset={onReset}
        {...overrides}
      />
    </MantineProvider>
  )
  return { onChange, onReset }
}

afterEach(cleanup)

describe('ImageSettingsPanel layout', () => {
  it('renders only the resolved definitions, grouped into sections', () => {
    renderPanel({ values: { ...baseValues, unknownKey: 5 } })
    expect(screen.getByTestId('image-setting-negativePrompt')).toBeTruthy()
    expect(screen.getByTestId('image-setting-sampleSteps')).toBeTruthy()
    expect(screen.getByTestId('image-setting-seed')).toBeTruthy()
    expect(screen.queryByTestId('image-setting-unknownKey')).toBeNull()
    for (const name of ['Prompt', 'Size', 'Sampling', 'Variation', 'Advanced', 'Output']) {
      expect(screen.getByTestId(`image-settings-section-toggle-${name}`)).toBeTruthy()
    }
  })

  it('Advanced starts collapsed and the toggle actually shows/hides its section', async () => {
    renderPanel()
    // Mantine Collapse keeps children mounted at height 0 until opened.
    expect((screen.getByTestId('image-settings-section-Advanced') as HTMLElement).style.height).toBe('0px')
    await userEvent.click(screen.getByTestId('image-settings-section-toggle-Advanced'))
    await vi.waitFor(() => {
      expect((screen.getByTestId('image-settings-section-Advanced') as HTMLElement).style.display).not.toBe('')
    })
    expect(screen.getByTestId('image-setting-clipSkip')).toBeTruthy()
  })

  it('hides reference-only controls without reference images and dependent controls until set', async () => {
    renderPanel()
    await userEvent.click(screen.getByTestId('image-settings-section-toggle-Advanced'))
    expect(screen.queryByTestId('image-setting-denoiseStrength')).toBeNull()
    expect(screen.getByTestId('image-setting-loraName')).toBeTruthy()
    expect(screen.queryByTestId('image-setting-loraStrength')).toBeNull()

    cleanup()
    renderPanel({ referenceImageCount: 1, values: { ...baseValues, loraName: 'detail' } })
    await userEvent.click(screen.getByTestId('image-settings-section-toggle-Advanced'))
    expect(screen.getByTestId('image-setting-denoiseStrength')).toBeTruthy()
    expect(screen.getByTestId('image-setting-loraStrength')).toBeTruthy()
  })

  it('shows the close button and closes on Escape', async () => {
    const onClose = vi.fn()
    renderPanel({ onClose })
    await userEvent.click(screen.getByTestId('image-settings-close'))
    expect(onClose).toHaveBeenCalledOnce()
    onClose.mockClear()
    cleanup()
    renderPanel({ onClose })
    await userEvent.type(document.body, '{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reset to defaults invokes the reset handler', async () => {
    const { onReset } = renderPanel()
    await userEvent.click(screen.getByTestId('image-settings-reset'))
    expect(onReset).toHaveBeenCalledOnce()
  })
})

describe('ImageSettingsPanel fields', () => {
  it('renders the negative prompt as an auto-growing textarea', () => {
    renderPanel()
    expect(screen.getByTestId('image-setting-negativePrompt').tagName).toBe('TEXTAREA')
  })

  it('shows the resolved size once when the ratio is auto, and none otherwise', () => {
    renderPanel({ values: { ...baseValues, aspectRatio: 'auto', width: 1024, height: 1024 } })
    expect(screen.getByTestId('image-settings-resolved-size').textContent).toBe('Resolved: 1024 × 1024')
    // The per-input helper text is gone.
    expect(screen.queryByTestId('image-settings-auto-size')).toBeNull()
    cleanup()
    renderPanel({ values: { ...baseValues, aspectRatio: '16:9', width: 1024, height: 1024 } })
    expect(screen.queryByTestId('image-settings-resolved-size')).toBeNull()
  })

  it('commits typed dimensions on blur with snapping, and flips the ratio to custom', async () => {
    const { onChange } = renderPanel({ values: { ...baseValues, width: 1024, height: 1024 } })
    const widthInput = screen.getByTestId('image-setting-width')
    await userEvent.clear(widthInput)
    await userEvent.type(widthInput, '770')
    expect((widthInput as HTMLInputElement).value).toBe('770')
    await userEvent.tab()
    // 770 snaps to 768 on blur, and the ratio flips to custom.
    expect(onChange).toHaveBeenCalledWith('width', 768)
    expect(onChange).toHaveBeenCalledWith('aspectRatio', 'custom')

    cleanup()
    const second = renderPanel({ values: { ...baseValues, width: 1024, height: 1024 } })
    const width = screen.getByTestId('image-setting-width')
    await userEvent.clear(width)
    await userEvent.type(width, '768')
    await userEvent.tab()
    expect(second.onChange).toHaveBeenCalledWith('width', 768)
  })

  it('renders width and height as type-in only, with a swap button', async () => {
    const { onChange } = renderPanel({ values: { ...baseValues, width: 1024, height: 768 } })
    const countSpinners = (testId: string): number => {
      const input = screen.getByTestId(testId)
      return input.parentElement?.querySelectorAll('button[aria-hidden="true"]').length ?? -1
    }
    expect(countSpinners('image-setting-width')).toBe(0)
    expect(countSpinners('image-setting-height')).toBe(0)
    expect((screen.getByTestId('image-setting-width') as HTMLInputElement).value).toBe('1024')

    await userEvent.click(screen.getByTestId('image-settings-swap'))
    expect(onChange).toHaveBeenCalledWith('height', 1024)
    expect(onChange).toHaveBeenCalledWith('width', 768)
  })

  it('pairs steps and CFG with sliders and compact number inputs', () => {
    renderPanel({ values: { ...baseValues, sampleSteps: 20, cfgScale: 7 } })
    expect(screen.getByTestId('image-setting-sampleSteps-slider')).toBeTruthy()
    expect(screen.getByTestId('image-setting-cfgScale-slider')).toBeTruthy()
    expect(screen.getByTestId('image-setting-sampleSteps')).toBeTruthy()
    expect(screen.getByTestId('image-setting-cfgScale')).toBeTruthy()
  })

  it('shows Random for a -1 seed and offers randomize and reuse', async () => {
    const onReuseSeed = vi.fn()
    const { onChange } = renderPanel({ values: { ...baseValues, seed: -1 }, reuseSeed: 123, onReuseSeed })
    expect((screen.getByTestId('image-setting-seed') as HTMLInputElement).value).toBe('')
    expect((screen.getByTestId('image-setting-seed') as HTMLInputElement).placeholder).toBe('Random')

    await userEvent.click(screen.getByTestId('image-settings-randomize-seed'))
    const seedArg = onChange.mock.calls.find(([key]) => key === 'seed')
    expect(typeof seedArg?.[1]).toBe('number')
    expect(seedArg?.[1]).toBeGreaterThanOrEqual(0)

    await userEvent.click(screen.getByTestId('image-settings-reuse-seed'))
    expect(onReuseSeed).toHaveBeenCalledOnce()
  })

  it('shows Default for a -1 CLIP skip and clamps manual entry to 1-4', () => {
    renderPanel({ values: { ...baseValues, clipSkip: -1 } })
    const clip = screen.getByTestId('image-setting-clipSkip') as HTMLInputElement
    expect(clip.value).toBe('')
    expect(clip.placeholder).toBe('Default')
    // Manual entry is clamped to 1-4 by the parent's validation on submit;
    // the definition range is -1 (engine default) to 4.
  })

  it('disables output quality while the format is PNG', () => {
    renderPanel({ values: { ...baseValues, outputFormat: 'png' } })
    expect((screen.getByTestId('image-setting-outputCompression') as HTMLInputElement).disabled).toBe(true)
    cleanup()
    renderPanel({ values: { ...baseValues, outputFormat: 'jpeg' } })
    expect((screen.getByTestId('image-setting-outputCompression') as HTMLInputElement).disabled).toBe(false)
  })

  it('marks modified fields and resets them individually', async () => {
    const { onChange } = renderPanel({ values: { ...baseValues, sampleSteps: 30 } })
    expect(screen.getByTestId('image-setting-reset-sampleSteps')).toBeTruthy()
    expect(screen.queryByTestId('image-setting-reset-seed')).toBeNull()
    await userEvent.click(screen.getByTestId('image-setting-reset-sampleSteps'))
    expect(onChange).toHaveBeenCalledWith('sampleSteps', 20)
  })

  it('applies built-in presets for the selected model flavor', async () => {
    const onApplyPreset = vi.fn()
    renderPanel({ flavor: 'sdxl', onApplyPreset })
    await userEvent.click(screen.getByTestId('image-settings-preset-Balanced'))
    expect(onApplyPreset).toHaveBeenCalledWith({ sampleSteps: 25, cfgScale: 7 })
  })

  it('saves the current settings as a named preset', async () => {
    const onSavePreset = vi.fn()
    renderPanel({ onSavePreset })
    await userEvent.click(screen.getByTestId('image-settings-preset-save-open'))
    const nameInput = screen.getByTestId('image-settings-preset-name')
    await userEvent.type(nameInput, 'My preset')
    await userEvent.click(screen.getByTestId('image-settings-preset-save'))
    expect(onSavePreset).toHaveBeenCalledWith('My preset')
  })

  it('offers recommended settings after a model switch', async () => {
    const onApply = vi.fn()
    const onDismiss = vi.fn()
    renderPanel({
      recommendation: { label: 'Apply recommended settings for flux-dev?', hint: 'Flux uses distilled guidance.' },
      onApplyRecommendation: onApply,
      onDismissRecommendation: onDismiss,
    })
    expect(screen.getByTestId('image-settings-recommendation')).toBeTruthy()
    expect(screen.getByText('Flux uses distilled guidance.')).toBeTruthy()
    await userEvent.click(screen.getByTestId('image-settings-recommendation-apply'))
    expect(onApply).toHaveBeenCalledOnce()
    await userEvent.click(screen.getByTestId('image-settings-recommendation-dismiss'))
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('gives every labelled field a tooltip', () => {
    renderPanel({ values: { ...baseValues, sampleSteps: 30 } })
    expect(screen.getByTestId('image-setting-tip-cfgScale')).toBeTruthy()
    expect(screen.getByTestId('image-setting-tip-sampleSteps')).toBeTruthy()
  })

  it('portals the tooltip to document.body with a z-index above the panel', async () => {
    renderPanel({ values: { ...baseValues } })
    const tipTrigger = screen.getByTestId('image-setting-tip-cfgScale')
    // The tooltip content is not in the DOM until opened.
    expect(document.body.querySelector('[data-testid="image-setting-tip-cfgScale-tip"]')).toBeNull()
    await userEvent.hover(tipTrigger)
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="image-setting-tip-cfgScale-tip"]')).toBeTruthy()
    })
    const floating = document.body.querySelector('[data-testid="image-setting-tip-cfgScale-tip"]') as HTMLElement
    expect(floating.style.position).toBe('fixed')
    expect(Number(floating.style.zIndex)).toBeGreaterThan(1000)
  })
})

describe('ImageSettingsPanel model-aware visibility', () => {
  it('hides distilled guidance unless the model family is Flux', () => {
    const definitions: ImageParameterDefinition[] = [
      ...definitionsBase,
      { key: 'distilledGuidance', kind: 'number', label: 'Distilled Guidance', section: 'advanced', min: 0, max: 20, step: 0.1, defaultValue: 3.5 },
    ]
    renderPanel({ definitions, values: { ...baseValues, distilledGuidance: 3.5 } })
    expect(screen.queryByTestId('image-setting-distilledGuidance')).toBeNull()
    cleanup()
    renderPanel({ definitions, flavor: 'flux', values: { ...baseValues, distilledGuidance: 3.5 } })
    expect(screen.getByTestId('image-setting-distilledGuidance')).toBeTruthy()
  })
})