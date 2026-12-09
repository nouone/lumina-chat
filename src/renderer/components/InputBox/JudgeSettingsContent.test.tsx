/**
 * @vitest-environment jsdom
 */

import { MantineProvider } from '@mantine/core'
import { fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@/test-utils'
import { JudgeSettingsContent } from './JudgeSettingsContent'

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

// SegmentedControl's floating indicator needs a ResizeObserver in jsdom.
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

const mocks = vi.hoisted(() => ({
  settingsState: {
    executorJudge: undefined as
      | { enabled?: boolean; mode?: string; judgeProvider?: string; judgeModelId?: string; maxCycles?: number }
      | undefined,
  },
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (state: typeof mocks.settingsState) => unknown) => selector(mocks.settingsState),
}))

vi.mock('@/hooks/useProviders', () => ({
  // The same source the model picker uses: every configured provider, with
  // enriched models (API key, OAuth and custom providers alike).
  useProviders: () => ({
    providers: [
      { id: 'openrouter', name: 'OpenRouter', models: [{ modelId: 'openrouter/auto', nickname: 'Auto' }] },
      {
        id: 'chatgpt-subscription',
        name: 'ChatGPT Subscription',
        models: [{ modelId: 'gpt-5', nickname: 'GPT-5', reasoningEfforts: ['minimal', 'low', 'medium', 'high'] }],
      },
      {
        id: 'custom-provider-1',
        name: 'Lamina',
        models: [{ modelId: 'qwen-local', nickname: 'Qwen Local', reasoningControl: 'strata' }],
      },
    ],
    favoritedModels: [],
    favoriteModel: vi.fn(),
    unfavoriteModel: vi.fn(),
    isFavoritedModel: () => false,
  }),
}))

function renderContent(enabled = true) {
  return render(
    <MantineProvider>
      <JudgeSettingsContent settings={{ enabled }} onPatch={vi.fn()} />
    </MantineProvider>
  )
}

describe('JudgeSettingsContent provider selector', () => {
  it('lists every configured provider including OpenRouter and subscription', () => {
    const { container } = renderContent()
    const options = Array.from(container.querySelectorAll('option')).map((option) => option.textContent)
    expect(options).toContain('OpenRouter')
    expect(options).toContain('ChatGPT Subscription')
    expect(options).toContain('Lamina')
    // The chat model stays the default Judge choice.
    expect(options.some((option) => option?.includes('Same as chat model'))).toBe(true)
  })

  it('offers the selected provider\'s models', () => {
    mocks.settingsState.executorJudge = undefined
    const { container } = render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true, judgeProvider: 'openrouter' }}
          onPatch={vi.fn()}
        />
      </MantineProvider>
    )
    const options = Array.from(container.querySelectorAll('option')).map((option) => option.textContent)
    expect(options).toContain('Auto')
  })

  it('renders the enable toggle and mode control', () => {
    renderContent()
    expect(screen.getByTestId('judge-enabled-toggle')).toBeTruthy()
    expect(screen.getByTestId('judge-mode-control')).toBeTruthy()
    expect(screen.getByTestId('judge-cycles-slider')).toBeTruthy()
  })
})

describe('JudgeSettingsContent reasoning effort', () => {
  it('shows the selector with the model-supported levels and defaults to Medium', () => {
    mocks.settingsState.executorJudge = undefined
    const { container } = render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true, judgeProvider: 'custom-provider-1', judgeModelId: 'qwen-local' }}
          onPatch={vi.fn()}
        />
      </MantineProvider>
    )
    const select = screen.getByTestId('judge-reasoning-effort') as HTMLSelectElement
    expect(select).toBeTruthy()
    // Strata levels: default/off/low/medium/high, effective default is Medium.
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      'default',
      'off',
      'low',
      'medium',
      'high',
    ])
    expect(select.value).toBe('medium')
    void container
  })

  it('lists the model capability efforts for the subscription provider', () => {
    mocks.settingsState.executorJudge = undefined
    render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true, judgeProvider: 'chatgpt-subscription', judgeModelId: 'gpt-5' }}
          onPatch={vi.fn()}
        />
      </MantineProvider>
    )
    const select = screen.getByTestId('judge-reasoning-effort') as HTMLSelectElement
    // The levels follow the model's capability list; 'default' always leads.
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      'default',
      'minimal',
      'low',
      'medium',
      'high',
    ])
  })

  it('hides the selector for models without reasoning control', () => {
    mocks.settingsState.executorJudge = undefined
    render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true, judgeProvider: 'openrouter', judgeModelId: 'openrouter/auto' }}
          onPatch={vi.fn()}
        />
      </MantineProvider>
    )
    expect(screen.queryByTestId('judge-reasoning-effort')).toBeNull()
  })

  it('hides the selector when the Judge model is unknown/unresolved', () => {
    mocks.settingsState.executorJudge = undefined
    // No judge provider/model and no chat model fallback: nothing to detect.
    renderContent()
    expect(screen.queryByTestId('judge-reasoning-effort')).toBeNull()
  })

  it('patches the selected level and honors the stored override', () => {
    mocks.settingsState.executorJudge = undefined
    const onPatch = vi.fn()
    const first = render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true, judgeProvider: 'custom-provider-1', judgeModelId: 'qwen-local' }}
          onPatch={onPatch}
        />
      </MantineProvider>
    )
    const select = screen.getByTestId('judge-reasoning-effort')
    fireEvent.change(select, { target: { value: 'high' } })
    expect(onPatch).toHaveBeenCalledWith({ judgeReasoningEffort: 'high' })
    first.unmount()

    // A stored override wins over the implicit Medium default.
    render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{
            enabled: true,
            judgeProvider: 'custom-provider-1',
            judgeModelId: 'qwen-local',
            judgeReasoningEffort: 'off',
          }}
          onPatch={vi.fn()}
        />
      </MantineProvider>
    )
    expect((screen.getByTestId('judge-reasoning-effort') as HTMLSelectElement).value).toBe('off')
  })

  it('resolves capabilities from the chat model fallback for a same-as-chat Judge', () => {
    mocks.settingsState.executorJudge = undefined
    render(
      <MantineProvider>
        <JudgeSettingsContent
          settings={{ enabled: true }}
          onPatch={vi.fn()}
          sessionModel={{ provider: 'custom-provider-1', modelId: 'qwen-local' }}
        />
      </MantineProvider>
    )
    const select = screen.getByTestId('judge-reasoning-effort') as HTMLSelectElement
    expect(select.value).toBe('medium')
  })
})