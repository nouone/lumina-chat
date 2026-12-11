// @vitest-environment jsdom
import { MantineProvider } from '@mantine/core'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImageGenerationProgressIndicator, formatImageGenerationProgress } from './ImageGenerationProgressIndicator'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
})

function renderIndicator(update?: Parameters<typeof ImageGenerationProgressIndicator>[0]['update']) {
  return render(
    <MantineProvider>
      <ImageGenerationProgressIndicator update={update} />
    </MantineProvider>
  )
}

afterEach(() => {
  cleanup()
})

describe('formatImageGenerationProgress', () => {
  it('composes the compact telemetry line', () => {
    expect(
      formatImageGenerationProgress({
        step: 18,
        totalSteps: 30,
        percent: 60,
        iterationsPerSecond: 4.28,
        elapsedMs: 4200,
        remainingMs: 2800,
      })
    ).toBe('Step 18/30 · 60% · 4.3 it/s · 4.2s · ETA 2.8s')
  })

  it('returns undefined without telemetry', () => {
    expect(formatImageGenerationProgress(undefined)).toBeUndefined()
    expect(formatImageGenerationProgress({})).toBeUndefined()
  })

  it('shows the execution stage alongside sampling telemetry, not instead of it', () => {
    expect(
      formatImageGenerationProgress({
        stage: 'sampling',
        detail: 'positive_prompt',
        step: 18,
        totalSteps: 30,
        percent: 60,
        iterationsPerSecond: 4.3,
        elapsedMs: 4200,
      })
    ).toBe('sampling (positive_prompt) · Step 18/30 · 60% · 4.3 it/s · 4.2s')
  })

  it('shows the stage with the stage detail when no steps are reported', () => {
    expect(formatImageGenerationProgress({ stage: 'vae_decode', elapsedMs: 1500 })).toBe('vae_decode · 1.5s')
  })

  it('falls back to the queue position when only queuing telemetry exists', () => {
    expect(formatImageGenerationProgress({ queuePosition: 2 })).toBe('Queued · #3')
  })
})

describe('ImageGenerationProgressIndicator', () => {
  it('shows an indeterminate indicator without detailed telemetry', () => {
    renderIndicator()
    expect(screen.getByText('Generating image')).toBeTruthy()
    expect(screen.getByTestId('image-generation-progress')).toBeTruthy()
  })

  it('shows the detailed line and preview frame when advertised', () => {
    renderIndicator({
      stage: 'sampling',
      step: 18,
      totalSteps: 30,
      percent: 60,
      iterationsPerSecond: 4.3,
      elapsedMs: 4200,
      previewImage: 'data:image/png;base64,PREVIEW',
    })
    expect(screen.getByText('Generating image · sampling · Step 18/30 · 60% · 4.3 it/s · 4.2s')).toBeTruthy()
    expect(screen.getByTestId('image-generation-preview')).toBeTruthy()
  })
})