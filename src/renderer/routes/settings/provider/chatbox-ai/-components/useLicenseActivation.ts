import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRefreshChatboxAIModelsOnLicenseChange } from '@/hooks/useChatboxAIModels'
import { getLicenseDetailRealtime, type LicenseDetailError } from '@/packages/remote'
import * as premiumActions from '@/stores/premiumActions'
import { settingsStore } from '@/stores/settingsStore'

interface Settings {
  licenseKey?: string
  licenseInstances?: Record<string, any>
  memorizedManualLicenseKey?: string
  licenseActivationMethod?: 'login' | 'manual'
}

interface UseLicenseActivationParams {
  settings: Settings
  onActivationSuccess?: () => void
}

export function useLicenseActivation({ settings, onActivationSuccess }: UseLicenseActivationParams) {
  const [memorizedManualLicenseKey, setMemorizedManualLicenseKey] = useState(settings.memorizedManualLicenseKey || '')

  // Track previous key value to detect user input
  const prevKeyRef = useRef(memorizedManualLicenseKey)

  // Sync memorizedManualLicenseKey to settings
  useEffect(() => {
    if (memorizedManualLicenseKey !== settings.memorizedManualLicenseKey) {
      settingsStore.setState({ memorizedManualLicenseKey })
    }
  }, [memorizedManualLicenseKey, settings.memorizedManualLicenseKey])
  const [isDeactivating, setIsDeactivating] = useState(false)
  const [activating, setActivating] = useState(false)
  const [activateError, setActivateError] = useState<string | undefined>()

  // Only count as 'activated' when activated manually, avoiding UI errors when the same license is used via both login and manual
  const autoValidated = premiumActions.useAutoValidate()
  // Backward compatible: if there's no licenseActivationMethod but there is a licenseKey, also treat it as manual mode
  const activated =
    autoValidated &&
    ((settings as any).licenseActivationMethod === 'manual' ||
      (!(settings as any).licenseActivationMethod && !!(settings as any).licenseKey))

  const { data: licenseDetailResponse, error: queryError } = useQuery({
    queryKey: ['license-detail', memorizedManualLicenseKey],
    queryFn: async () => {
      const res = await getLicenseDetailRealtime({ licenseKey: memorizedManualLicenseKey })
      return res
    },
    enabled: !!memorizedManualLicenseKey && activated,
  })

  const licenseDetail = licenseDetailResponse?.data
  // Merge two error sources: 1) API returns 200 but with an error field  2) API returns 4xx/5xx thrown by ofetch
  const licenseDetailError: LicenseDetailError | undefined =
    licenseDetailResponse?.error || (queryError as any)?.data?.error || (queryError as any)?.error

  useRefreshChatboxAIModelsOnLicenseChange(memorizedManualLicenseKey, licenseDetailError ? undefined : licenseDetail)

  const activate = useCallback(async () => {
    try {
      setActivating(true)
      setActivateError(undefined)
      const result = await premiumActions.activate(memorizedManualLicenseKey || '', 'manual')
      if (!result.valid) {
        setActivateError(result.error)
      } else {
        onActivationSuccess?.()
      }
    } catch (e: unknown) {
      // Extract the specific error info: the API's error object or a generic error message
      const err = e as { data?: { error?: { detail?: string } }; message?: string }
      const errorDetail = err?.data?.error?.detail || err?.message || 'Unknown error'
      setActivateError(errorDetail)
    } finally {
      setActivating(false)
    }
  }, [memorizedManualLicenseKey, onActivationSuccess])

  const deactivate = useCallback(async () => {
    try {
      setIsDeactivating(true)
      await premiumActions.deactivate()
    } finally {
      setIsDeactivating(false)
    }
  }, [])

  // Auto-activate when license key is entered by user
  useEffect(() => {
    // Only trigger auto-activation when key actually changes (user input)
    const isUserInput = memorizedManualLicenseKey !== prevKeyRef.current && memorizedManualLicenseKey.length >= 36

    if (!isDeactivating && isUserInput && !settings.licenseInstances?.[memorizedManualLicenseKey] && !activated) {
      activate()
    }

    // Update ref to track the current value
    prevKeyRef.current = memorizedManualLicenseKey
  }, [memorizedManualLicenseKey, activate, settings.licenseInstances, isDeactivating, activated])

  return {
    memorizedManualLicenseKey,
    setMemorizedManualLicenseKey,
    licenseDetail,
    licenseDetailError,
    activated,
    activating,
    activateError,
    activate,
    deactivate,
    isDeactivating,
    setIsDeactivating,
  }
}
