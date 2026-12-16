import {
  CANCEL_MODEL_CONNECTION,
  type ConnectionTestResult,
  MODEL_CONNECTION_PROGRESS,
  type ModelConnectionProgress,
  type ModelConnectionRequest,
  type ModelConnectionResult,
  type ModelConnectionTestState,
  TEST_MODEL_CONNECTION,
} from '@shared/provider-connection'
import { runConnectionTest } from '@shared/provider-connection-probes'
import { getProviderDefinition } from '@shared/providers'
import type { Config, ProviderModelInfo } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { ipcMain, type WebContents } from 'electron'
import { CredentialStorageError } from './desktop-credential-store'
import type { DesktopSettingsAuthority } from './desktop-settings'

const MODEL_TYPES: readonly NonNullable<ProviderModelInfo['type']>[] = ['chat', 'embedding', 'rerank', 'image']
const MODES: readonly NonNullable<ModelConnectionRequest['mode']>[] = ['capabilities', 'ping']

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}

const REQUEST_FIELDS = new Set(['operationId', 'providerId', 'modelId', 'modelType', 'mode', 'vision'])
const SECRET_FIELDS = ['apiKey', 'accessKey', 'secretKey', 'sessionToken'] as const

function parseRequest(args: unknown[]): ModelConnectionRequest | undefined {
  const [raw] = args
  if (args.length !== 1 || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  // Reject draft/credential fields: the renderer sends identity only.
  for (const key of Object.keys(record)) {
    if (!REQUEST_FIELDS.has(key)) return undefined
  }
  const { operationId, providerId, modelId, modelType, mode, vision } = record
  if (
    typeof operationId !== 'string' ||
    !operationId.trim() ||
    operationId.length > 256 ||
    typeof providerId !== 'string' ||
    !providerId.trim() ||
    providerId.length > 256 ||
    typeof modelId !== 'string' ||
    !modelId.trim() ||
    modelId.length > 256 ||
    (modelType !== undefined && !isOneOf(MODEL_TYPES, modelType)) ||
    (mode !== undefined && !isOneOf(MODES, mode)) ||
    (vision !== undefined && typeof vision !== 'boolean')
  ) {
    return undefined
  }
  return { operationId, providerId, modelId, modelType, mode, vision }
}

function collectSecrets(providerSettings: Record<string, unknown> | undefined): string[] {
  if (!providerSettings) return []
  const secrets: string[] = []
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim().length >= 8) secrets.push(value)
  }
  for (const field of SECRET_FIELDS) push(providerSettings[field])
  const oauth = providerSettings.oauth as { accessToken?: unknown; refreshToken?: unknown } | undefined
  push(oauth?.accessToken)
  push(oauth?.refreshToken)
  return secrets
}

function redactText(text: string, secrets: string[]): string {
  let redacted = text
  for (const secret of secrets) redacted = redacted.split(secret).join('***')
  return redacted
}

function redactResult(result: ConnectionTestResult | undefined, secrets: string[]): ConnectionTestResult | undefined {
  if (!result?.error) return result
  return { ...result, error: redactText(result.error, secrets) }
}

function redactState(state: ModelConnectionTestState, secrets: string[]): ModelConnectionTestState {
  return {
    ...state,
    basicTest: redactResult(state.basicTest, secrets),
    visionTest: redactResult(state.visionTest, secrets),
    toolTest: redactResult(state.toolTest, secrets),
  }
}

function isAuthorized(
  owner: WebContents | undefined,
  event: { sender: unknown; senderFrame: unknown }
): owner is WebContents {
  return Boolean(owner && event.senderFrame && event.sender === owner && event.senderFrame === owner.mainFrame)
}

export function registerProviderConnectionHandler(
  getOwner: () => WebContents | undefined,
  authority: Pick<DesktopSettingsAuthority, 'readForOperation'>,
  createDependencies: () => Promise<ModelDependencies>,
  getConfig: () => Config
) {
  const active = new Map<string, { owner: WebContents; controller: AbortController }>()

  ipcMain.handle(TEST_MODEL_CONNECTION, async (event, ...args: unknown[]): Promise<ModelConnectionResult> => {
    const owner = getOwner()
    if (!isAuthorized(owner, event)) {
      return { ok: false, error: 'unauthorized' }
    }
    const request = parseRequest(args)
    if (!request) return { ok: false, error: 'invalid-request' }

    const controller = new AbortController()
    active.set(request.operationId, { owner, controller })
    try {
      const { settings } = authority.readForOperation()
      const builtin = getProviderDefinition(request.providerId)
      const custom = settings.customProviders?.find(
        (provider) => provider.id === request.providerId && provider.isCustom
      )
      if (!builtin && !custom) return { ok: false, error: 'unknown-provider' }

      const providerSettings = {
        ...(builtin ?? custom)?.defaultSettings,
        ...settings.providers?.[request.providerId],
      } as Record<string, unknown>
      const secrets = collectSecrets(providerSettings)
      const dependencies = await createDependencies()
      const state = await runConnectionTest({
        settings,
        providerId: request.providerId,
        modelId: request.modelId,
        configs: getConfig(),
        dependencies,
        modelType: request.modelType,
        mode: request.mode,
        vision: request.vision,
        signal: controller.signal,
        onStateChange: (state) => {
          // Progress stays bound to the initiating owner; credentials never ride along.
          if (getOwner() === owner) {
            owner.send(MODEL_CONNECTION_PROGRESS, {
              operationId: request.operationId,
              state: redactState(state, secrets),
            } satisfies ModelConnectionProgress)
          }
        },
      })
      return { ok: true, state: redactState(state, secrets) }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof CredentialStorageError ? 'credentials-unavailable' : 'connection-test-failed',
      }
    } finally {
      active.delete(request.operationId)
    }
  })

  ipcMain.handle(CANCEL_MODEL_CONNECTION, (event, ...args: unknown[]) => {
    const owner = getOwner()
    if (!isAuthorized(owner, event)) {
      return { ok: false, error: 'unauthorized' }
    }
    const [operationId] = args
    if (args.length !== 1 || typeof operationId !== 'string' || !operationId.trim() || operationId.length > 256) {
      return { ok: false, error: 'invalid-request' }
    }
    const running = active.get(operationId)
    if (running && running.owner === owner) running.controller.abort()
    return { ok: true }
  })
}
