// @vitest-environment jsdom

import NiceModal from '@ebay/nice-modal-react'
import { MantineProvider } from '@mantine/core'
import type { ProviderModelInfo, Settings } from '@shared/types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  apiRequest: vi.fn(),
  settings: { current: {} as Settings },
}))

vi.mock('@/adapters', () => ({
  createModelDependencies: async () => ({
    request: { apiRequest: mocks.apiRequest, fetchWithOptions: vi.fn() },
  }),
}))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: () => mocks.settings.current },
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: {},
}))
// ModelEdit only reaches platform for Test Model; stub it so the renderer i18n
// bootstrap is not pulled into this suite.
vi.mock('@/platform', () => ({ default: { getConfig: async () => ({}) } }))
vi.mock('@/components/ui/tooltip', () => ({
  AppTooltip: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))
vi.mock('@/components/common/AdaptiveModal', () => {
  const AdaptiveModal = ({ children, opened }: { children: ReactNode; opened: boolean }) =>
    opened ? <div role="dialog">{children}</div> : null
  AdaptiveModal.Actions = ({ children }: { children: ReactNode }) => <div>{children}</div>
  AdaptiveModal.CloseButton = (props: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      Close
    </button>
  )
  return { AdaptiveModal }
})

import ModelEdit from './ModelEdit'

NiceModal.register('model-edit', ModelEdit)

const PROVIDER_ID = 'custom-provider-lamina'
const MODEL_ID = 'qwen3.8-flash-next-iq3_s'

const LAMINA_PROPS = {
  default_generation_settings: { n_ctx: 786432, params: { n_predict: -1 } },
  chat_template_caps: { supports_tools: true, supports_reasoning_effort: true },
  modalities: { vision: true },
  build_info: 'Lamina 0.4',
  capabilities: { conversation_cache: { supported: true, mode: 'hybrid', deletion: true, naming: true } },
}

function baseSettings(models: ProviderModelInfo[] = []): Settings {
  return {
    providers: { [PROVIDER_ID]: { apiHost: 'http://localhost:8080/v1', apiKey: 'abc', models } },
    customProviders: [{ id: PROVIDER_ID, name: 'Lamina', type: 'openai', isCustom: true }],
  } as unknown as Settings
}

/** Mantine renders these inputs with a thousands separator. */
function numericInput(placeholder: string): number | undefined {
  const raw = (screen.getByPlaceholderText(placeholder) as HTMLInputElement).value
  return raw ? Number(raw.replace(/,/g, '')) : undefined
}

async function openEditor(model?: ProviderModelInfo) {
  let resolved: ProviderModelInfo | undefined
  render(
    <MantineProvider>
      <NiceModal.Provider />
    </MantineProvider>
  )
  await act(async () => {
    void NiceModal.show('model-edit', { providerId: PROVIDER_ID, model }).then((value) => {
      resolved = value as ProviderModelInfo
    })
  })
  return {
    getResolved: () => resolved,
    button: (name: RegExp | string) => screen.getByRole<HTMLButtonElement>('button', { name }),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.settings.current = baseSettings()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ModelEdit Detect Model', () => {
  test('sits immediately before Test Model, as a separate action', async () => {
    const ui = await openEditor()
    const names = Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim())
    const detect = names.indexOf('Detect Model')
    expect(detect).toBeGreaterThanOrEqual(0)
    expect(names[detect + 1]).toBe('Test Model')
    expect(ui.button(/^Save$/)).toBeTruthy()
  })

  test('populates advertised settings from GET /props at the server root', async () => {
    mocks.apiRequest.mockResolvedValue(new Response(JSON.stringify(LAMINA_PROPS), { status: 200 }))
    const ui = await openEditor()
    // A brand-new model: the user types the id, then detects.
    fireEvent.change(screen.getByTestId('settings-provider-model-editor-id'), { target: { value: MODEL_ID } })

    await act(async () => {
      fireEvent.click(ui.button('Detect Model'))
    })

    await waitFor(() => expect(mocks.apiRequest).toHaveBeenCalledTimes(1))
    expect(mocks.apiRequest.mock.calls[0][0]).toMatchObject({
      url: 'http://localhost:8080/props',
      method: 'GET',
      headers: { Authorization: 'Bearer abc' },
    })

    await waitFor(() => expect(screen.getByText(/Lamina 0\.4/)).toBeTruthy())
    expect(numericInput('e.g. 128000')).toBe(786432)
    expect(numericInput('e.g. 4096')).toBeUndefined()
    expect(screen.getByText('hybrid · Naming · Deletion')).toBeTruthy()

    // Vision, Tool use and Strata Thinking control should all be ticked now.
    const checkedLabels = Array.from(document.querySelectorAll('.mantine-Checkbox-root'))
      .filter((root) => (root.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.checked)
      .map((root) => root.querySelector('.mantine-Checkbox-label')?.textContent?.trim())
    expect(checkedLabels).toEqual(expect.arrayContaining(['Vision', 'Tool use', 'Strata Thinking control']))

    ui.button(/^Save$/).click()
    await waitFor(() => expect(ui.getResolved()).toBeTruthy())
    expect(ui.getResolved()).toMatchObject({
      contextWindow: 786432,
      reasoningControl: 'strata',
      conversationCache: { supported: true, mode: 'hybrid', deletion: true, naming: true },
    })
    expect(ui.getResolved()?.capabilities).toEqual(expect.arrayContaining(['vision', 'tool_use', 'reasoning']))
  })

  test('keeps manual values when the server advertises nothing', async () => {
    mocks.apiRequest.mockResolvedValue(new Response('', { status: 404 }))
    const existing: ProviderModelInfo = {
      modelId: MODEL_ID,
      capabilities: ['vision'],
      contextWindow: 4096,
      maxOutput: 512,
      reasoningControl: 'strata',
    }
    mocks.settings.current = baseSettings([existing])
    const ui = await openEditor(existing)

    await act(async () => {
      fireEvent.click(ui.button('Detect Model'))
    })

    // /props then /v1/models, both empty.
    await waitFor(() => expect(mocks.apiRequest).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText('No capabilities advertised by this server.')).toBeTruthy())
    expect(numericInput('e.g. 128000')).toBe(4096)
    expect(numericInput('e.g. 4096')).toBe(512)

    ui.button(/^Save$/).click()
    await waitFor(() => expect(ui.getResolved()).toBeTruthy())
    expect(ui.getResolved()).toMatchObject({
      capabilities: ['vision'],
      contextWindow: 4096,
      maxOutput: 512,
      reasoningControl: 'strata',
    })
  })

  test('reports a detection failure without touching the form', async () => {
    mocks.apiRequest.mockRejectedValue(new Error('connection refused'))
    mocks.settings.current = baseSettings([{ modelId: MODEL_ID, contextWindow: 4096 }])
    const ui = await openEditor({ modelId: MODEL_ID, contextWindow: 4096 })

    await act(async () => {
      fireEvent.click(ui.button('Detect Model'))
    })

    await waitFor(() => expect(screen.getByText(/Detection failed: connection refused/)).toBeTruthy())
    expect(numericInput('e.g. 128000')).toBe(4096)
  })
})
