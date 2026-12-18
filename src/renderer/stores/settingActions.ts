import { ModelProviderEnum } from '@shared/types'
import { CREDENTIAL_FREE_PROVIDER_IDS } from '@shared/providers/local-engine-defaults'
import { getDefaultStore } from 'jotai'
import * as atoms from './atoms'
import { isChatboxAIProPlan } from './licensePlan'
import { settingsStore } from './settingsStore'
import { getProviderCredentialStatusMap } from '@/utils/provider-credential-status'

export async function needEditSetting(): Promise<boolean> {
  const settings = settingsStore.getState()

  // Chatbox AI is activated
  if (settings.licenseKey) {
    return false
  }

  if (settings.providers && Object.keys(settings.providers).length > 0) {
    const providers = settings.providers
    const keys = Object.keys(settings.providers)
    const status = await getProviderCredentialStatusMap()
    // Any provider configured with an API key or OAuth credential
    if (
      keys.some((key) => {
        return status[key]?.apiKey || status[key]?.oauth
      })
    ) {
      return false
    }
    // Bedrock configured with AWS credentials
    if (status[ModelProviderEnum.Bedrock]?.aws) {
      return false
    }
    // Ollama / LM Studio / local engine / custom provider configured with at least one model
    if (
      keys.some(
        (key) =>
          (CREDENTIAL_FREE_PROVIDER_IDS.has(key) || key.startsWith('custom-provider')) &&
          providers[key].models?.length
      )
    ) {
      return false
    }
  }
  return true
}

export function getLanguage() {
  return settingsStore.getState().language
}

export function getProxy() {
  return settingsStore.getState().proxy
}

export function getLicenseKey() {
  return settingsStore.getState().licenseKey
}

export function getLicenseDetail() {
  return settingsStore.getState().licenseDetail
}

export function isPaid() {
  return !!getLicenseKey()
}

export function isPro() {
  const settings = settingsStore.getState()
  return !!settings.licenseKey && isChatboxAIProPlan(settings.licenseDetail, settings.licensePlanName)
}

export function getRemoteConfig() {
  const store = getDefaultStore()
  return store.get(atoms.remoteConfigAtom)
}

export function getAutoGenerateTitle() {
  return settingsStore.getState().autoGenerateTitle
}

export function getExtensionSettings() {
  return settingsStore.getState().extension
}

/** Web search is automatic: on for every chat unless switched off globally. */
export function isWebSearchEnabled(): boolean {
  return settingsStore.getState().extension.webSearch.enabled !== false
}

export function setWebSearchEnabled(enabled: boolean) {
  const { extension, setSettings } = settingsStore.getState()
  setSettings({ extension: { ...extension, webSearch: { ...extension.webSearch, enabled } } })
}
