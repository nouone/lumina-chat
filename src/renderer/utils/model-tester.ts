import type { ModelConnectionTestState } from '@shared/provider-connection'
import { runConnectionTest } from '@shared/provider-connection-probes'
import type { Config, ProviderModelInfo, Settings } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import platform from '@/platform'
import { settingsService } from '@/stores/settingsStore'

export type TestResult = {
  status: 'success' | 'error' | 'pending'
  error?: string
}

export type ModelTestState = ModelConnectionTestState

export type TestModelOptions = {
  providerId: string
  modelId: string
  modelType?: ProviderModelInfo['type']
  settings: Settings
  configs: Config
  dependencies: ModelDependencies
  onStateChange?: (state: ModelTestState) => void
}

/**
 * Test a model's capabilities.
 *
 * On desktop the probe is mediated by the main-owned connection operation,
 * which resolves credentials from the committed snapshot; the settings,
 * configs and dependencies supplied here feed the local fallback on hosts
 * without that operation. Fixtures, deadlines and progress shape are shared
 * with the main operation via the shared probe runner.
 * @returns The final test state
 */
export async function testModelCapabilities(options: TestModelOptions): Promise<ModelTestState> {
  const { providerId, modelId, modelType, settings, configs, dependencies, onStateChange } = options
  if (platform.testModelConnection) {
    // Commit any draft credential edits before main admits the operation.
    await settingsService.flushPersistence()
    const result = await platform.testModelConnection(
      { providerId, modelId, modelType, mode: 'capabilities' },
      { onStateChange }
    )
    return result.ok ? result.state : { testing: false, basicTest: { status: 'error', error: result.error } }
  }
  return runConnectionTest({
    settings,
    providerId,
    modelId,
    configs,
    dependencies,
    modelType,
    mode: 'capabilities',
    onStateChange,
  })
}

/**
 * Lightweight connectivity ping used by the Model Rig self-check.
 */
export async function pingModel(
  options: Omit<TestModelOptions, 'onStateChange'> & { vision?: boolean; signal?: AbortSignal }
): Promise<{ ok: boolean; error?: string }> {
  const { providerId, modelId, settings, configs, dependencies, vision, signal } = options
  if (platform.testModelConnection) {
    await settingsService.flushPersistence()
    const result = await platform.testModelConnection({ providerId, modelId, mode: 'ping', vision }, { signal })
    if (!result.ok) return { ok: false, error: result.error }
    return pingOutcome(result.state)
  }
  const state = await runConnectionTest({
    settings,
    providerId,
    modelId,
    configs,
    dependencies,
    mode: 'ping',
    vision,
    signal,
  })
  return pingOutcome(state)
}

function pingOutcome(state: ModelTestState): { ok: boolean; error?: string } {
  return state.basicTest?.status === 'success'
    ? { ok: true }
    : { ok: false, error: state.basicTest?.error || 'Model test failed' }
}
