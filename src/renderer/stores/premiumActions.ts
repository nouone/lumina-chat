import {
  prepareLicenseActivation,
  licenseActivationSettings,
  licenseDeactivationSettings,
} from '@shared/services/license-activation'
import omit from 'lodash/omit'
import { FetchError } from 'ofetch'
import { useEffect } from 'react'
import { trackJkClickEvent } from '@/analytics/jk'
import { JK_EVENTS, JK_PAGE_NAMES } from '@/analytics/jk-events'
import { getLogger } from '@/lib/utils'
import { mcpController } from '@/packages/mcp/controller'
import { reportError } from '@/utils/sentry'
import * as remote from '../packages/remote'
import platform from '../platform'
import { authInfoStore } from './authInfoStore'
import { settingsStore, useSettingsStore } from './settingsStore'

const log = getLogger('premium-actions')

export function reconcileLoginLicenseState() {
  const settings = settingsStore.getState()
  if (settings.licenseActivationMethod !== 'login' || !settings.licenseKey) {
    return false
  }
  if (authInfoStore.getState().getTokens()) {
    return false
  }

  const licenseKey = settings.licenseKey
  settingsStore.setState((state) => ({
    licenseKey: '',
    licenseDetail: undefined,
    licensePlanName: undefined,
    licenseActivationMethod: undefined,
    licenseInstances: omit(state.licenseInstances, licenseKey),
    hasExpiredLicense: false,
    mcp: {
      ...state.mcp,
      enabledBuiltinServers: [],
    },
  }))
  settings.mcp.enabledBuiltinServers.forEach((serverId) => {
    mcpController.stopServer(serverId).catch(console.error)
  })
  remote.invalidateSessionRagConfigCache()
  log.info('Cleared stale login license state because auth tokens are missing')
  return true
}

export function initLoginLicenseStateReconciliation() {
  reconcileLoginLicenseState()
  return authInfoStore.subscribe(
    (state) => (state.accessToken && state.refreshToken ? 'signed-in' : 'signed-out'),
    (authState) => {
      if (authState === 'signed-out') {
        reconcileLoginLicenseState()
      }
    }
  )
}

/**
 * Automatically validate whether the current license is valid; clear related data if invalid
 * @returns {boolean} whether the user has validated before
 */
export function useAutoValidate(): boolean {
  // Vendor services are unavailable in Lite; this does not unlock paid features.
  return false
}

/**
 * Deactivate the current license
 * @param clearLoginState whether to clear login state (default true). Pass false when switching license under the login method
 */
export async function deactivate(clearLoginState = true) {
  const settings = settingsStore.getState()

  // If activated via login, also clear login state (unless switching license)
  if (clearLoginState && settings.licenseActivationMethod === 'login') {
    const { authInfoStore } = await import('./authInfoStore')
    authInfoStore.getState().clearTokens()
  }

  // Update local state
  settingsStore.setState((settings) => ({
    ...licenseDeactivationSettings(settings),
    mcp: {
      ...settings.mcp,
      enabledBuiltinServers: [],
    },
  }))
  // Stop all built-in MCP servers
  settings.mcp.enabledBuiltinServers.forEach((serverId) => {
    mcpController.stopServer(serverId).catch(console.error)
  })
  // Update server state (deactivate license)
  const licenseKey = settings.licenseKey || ''
  const licenseInstances = settings.licenseInstances || {}
  if (licenseKey && licenseInstances[licenseKey]) {
    await remote.deactivateLicense({
      licenseKey,
      instanceId: licenseInstances[licenseKey],
    })
  }
}

/**
 * Activate a new license key
 * @param licenseKey
 * @param method activation method: 'login' means activation via login, 'manual' means manual license key entry
 * @returns
 */
export async function activate(
  licenseKey: string,
  method: 'login' | 'manual' = 'manual',
  options?: { pageName?: string; accountEmail?: string }
) {
  const pageName = options?.pageName ?? JK_PAGE_NAMES.SETTING_PAGE
  const shouldTrackKeyVerifyEvent = method !== 'login'
  const result = await prepareLicenseActivation(licenseKey, {
    activate: async (key) =>
      remote.activateLicense({ licenseKey: key, instanceName: await platform.getInstanceName() }),
    getDetail: async (key) => {
      const response = await remote.getLicenseDetailRealtime({ licenseKey: key })
      return { detail: response.data ?? null, error: response.error }
    },
  })
  if (!result.valid) {
    if (shouldTrackKeyVerifyEvent) {
      trackJkClickEvent(JK_EVENTS.KEY_VERIFY_FAILED, {
        pageName,
        content: result.error,
        contentType: 'Chatbox AI',
        props: { content_add_info: { content: 'Chatbox AI' } },
      })
    }
    return result
  }
  const previous = settingsStore.getState()
  const switching = !!previous.licenseKey && previous.licenseKey !== result.licenseKey
  settingsStore.setState((current) => ({
    ...licenseActivationSettings(current, result, method, options?.accountEmail),
    ...(switching ? { mcp: { ...current.mcp, enabledBuiltinServers: [] } } : {}),
  }))
  if (switching) {
    previous.mcp.enabledBuiltinServers.forEach((serverId) => {
      mcpController.stopServer(serverId).catch(console.error)
    })
    const oldKey = previous.licenseKey!
    const oldInstance = previous.licenseInstances?.[oldKey]
    if (oldInstance) {
      void remote.deactivateLicense({ licenseKey: oldKey, instanceId: oldInstance }).catch(() => {
        log.warn('Failed to deactivate the previous license remotely')
      })
    }
  }
  if (method === 'manual') authInfoStore.getState().clearTokens()
  remote.invalidateSessionRagConfigCache()
  if (shouldTrackKeyVerifyEvent) {
    trackJkClickEvent(JK_EVENTS.KEY_VERIFY_SUCCESS, {
      pageName,
      content: licenseKey,
      contentType: 'Chatbox AI',
      props: { content_add_info: { content: 'Chatbox AI' } },
    })
  }
  log.info(`✅ Activated license key: ${licenseKey.slice(0, 8)}**** and cleared default RAG fallback models`)
  return result
}
