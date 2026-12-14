import type { ProviderModelInfo } from './types'

export const LIST_PROVIDER_MODELS = 'provider-discovery:list-models'

export type ProviderDiscoveryResult =
  | { ok: true; models: ProviderModelInfo[] }
  | {
      ok: false
      error: 'unauthorized' | 'invalid-request' | 'unknown-provider' | 'credentials-unavailable' | 'discovery-failed'
    }
