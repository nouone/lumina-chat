import type { ProviderModelInfo } from './types'

export const TEST_MODEL_CONNECTION = 'provider-connection:test-model'
export const CANCEL_MODEL_CONNECTION = 'provider-connection:cancel-model'
export const MODEL_CONNECTION_PROGRESS = 'provider-connection:progress'

export type ConnectionTestResult = {
  status: 'success' | 'error' | 'pending'
  error?: string
}

/** The shared progress/result shape of a capability test or ping. */
export type ModelConnectionTestState = {
  testing: boolean
  basicTest?: ConnectionTestResult
  visionTest?: ConnectionTestResult
  toolTest?: ConnectionTestResult
}

/**
 * Renderer-to-main connection request. Identity only: main resolves credentials
 * from the committed snapshot, so the renderer never sends key or credential fields.
 */
export type ModelConnectionRequest = {
  operationId: string
  providerId: string
  modelId: string
  modelType?: ProviderModelInfo['type']
  mode?: 'capabilities' | 'ping'
  vision?: boolean
}

export type ModelConnectionProgress = {
  operationId: string
  state: ModelConnectionTestState
}

export type ModelConnectionResult =
  | { ok: true; state: ModelConnectionTestState }
  | {
      ok: false
      error:
        | 'unauthorized'
        | 'invalid-request'
        | 'unknown-provider'
        | 'credentials-unavailable'
        | 'connection-test-failed'
    }

/** Per-provider credential presence booleans, without raw values. */
export type ProviderCredentialStatus = {
  apiKey: boolean
  aws: boolean
  oauth: boolean
}
