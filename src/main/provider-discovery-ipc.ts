import { LIST_PROVIDER_MODELS, type ProviderDiscoveryResult } from '@shared/provider-discovery'
import { getProviderDefinition } from '@shared/providers'
import { listBuiltinProviderModels, listCustomProviderModels } from '@shared/providers/list-models'
import { ProviderModelInfoSchema } from '@shared/types'
import type { ModelDependencies } from '@shared/types/adapters'
import { ipcMain, type WebContents } from 'electron'
import { CredentialStorageError } from './desktop-credential-store'
import type { DesktopSettingsAuthority } from './desktop-settings'

export function registerProviderDiscoveryHandler(
  getOwner: () => WebContents | undefined,
  authority: Pick<DesktopSettingsAuthority, 'readForOperation'>,
  createDependencies: () => Promise<ModelDependencies>
) {
  ipcMain.handle(LIST_PROVIDER_MODELS, async (event, ...args: unknown[]): Promise<ProviderDiscoveryResult> => {
    const owner = getOwner()
    if (!owner || !event.senderFrame || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      return { ok: false, error: 'unauthorized' }
    }
    const [providerId] = args
    if (args.length !== 1 || typeof providerId !== 'string' || !providerId.trim() || providerId.length > 256) {
      return { ok: false, error: 'invalid-request' }
    }

    try {
      const { settings } = authority.readForOperation()
      const builtin = getProviderDefinition(providerId)
      const custom = settings.customProviders?.find((provider) => provider.id === providerId && provider.isCustom)
      if (!builtin && !custom) return { ok: false, error: 'unknown-provider' }

      const providers = settings.providers ?? {}
      const providerSettings = { ...(builtin ?? custom)?.defaultSettings, ...providers[providerId] }
      const dependencies = await createDependencies()
      const models = builtin
        ? await listBuiltinProviderModels(providerId, providerSettings, providers, dependencies)
        : await listCustomProviderModels(custom?.type, providerSettings, dependencies)

      return { ok: true, models: ProviderModelInfoSchema.array().parse(models) }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof CredentialStorageError ? 'credentials-unavailable' : 'discovery-failed',
      }
    }
  })
}
