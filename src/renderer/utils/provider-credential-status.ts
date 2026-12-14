import { isUsingOAuth, mergeSharedOAuthProviderSettings } from '@shared/oauth'
import type { ProviderCredentialStatus } from '@shared/provider-connection'
import { useEffect, useState } from 'react'
import platform from '@/platform'
import { settingsStore, useSettingsStore } from '@/stores/settingsStore'

/**
 * Credential status per provider id. Desktop reads the booleans from the main
 * operation's committed snapshot; hosts without the main operation derive the
 * same shape from their own settings projection. Raw key values never leave
 * either side.
 */
export async function getProviderCredentialStatusMap(): Promise<Record<string, ProviderCredentialStatus>> {
  if (platform.getProviderCredentialStatus) {
    return await platform.getProviderCredentialStatus()
  }
  const settings = settingsStore.getState()
  const providers = settings.providers ?? {}
  return Object.fromEntries(
    Object.entries(providers).map(([id, providerSettings]) => [
      id,
      {
        apiKey: Boolean(providerSettings?.apiKey),
        aws: Boolean(providerSettings?.accessKey && providerSettings?.secretKey),
        oauth: isUsingOAuth(mergeSharedOAuthProviderSettings(id, providers), platform.type),
      },
    ])
  )
}

/**
 * Live per-provider credential status for form eligibility. Re-reads the main
 * snapshot whenever the providers slice changes, so committed credentials and
 * draft edits both surface without reading raw key values from storage.
 */
export function useProviderCredentialStatus(providerId: string): ProviderCredentialStatus | undefined {
  const providers = useSettingsStore((state) => state.providers)
  const [status, setStatus] = useState<Record<string, ProviderCredentialStatus>>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-read the main snapshot whenever the providers slice changes
  useEffect(() => {
    let cancelled = false
    void getProviderCredentialStatusMap().then((map) => {
      if (!cancelled) setStatus(map)
    })
    return () => {
      cancelled = true
    }
  }, [providers])
  return status?.[providerId]
}
