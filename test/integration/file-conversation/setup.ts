/**
 * Setup file for file-conversation integration tests
 *
 * platform/index.ts automatically returns TestPlatform when NODE_ENV=test
 * Here we only mock modules that would cause initialization problems
 */

import { vi } from 'vitest'
import platform from '../../../src/renderer/platform'
import type TestPlatform from '../../../src/renderer/platform/test_platform'

// Mock localStorage (Node.js has no localStorage)
const localStorageMock = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
  length: 0,
  key: vi.fn(() => null),
}
;(globalThis as any).localStorage = localStorageMock

// Mock window (some modules may depend on window)
if (typeof globalThis.window === 'undefined') {
  ;(globalThis as any).window = {
    localStorage: localStorageMock,
  }
}

// Mock settingActions (avoid depending on the real store)
vi.mock('@/stores/settingActions', () => ({
  getLicenseKey: () => process.env.CHATBOX_LICENSE_KEY || '',
  isPro: () => !!process.env.CHATBOX_LICENSE_KEY,
  getRemoteConfig: () => ({}),
}))

// Mock settingsStore
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      getSettings: () => ({
        licenseKey: process.env.CHATBOX_LICENSE_KEY || '',
        language: 'en',
      }),
    }),
  },
}))

// Mock uiStore (avoid localStorage access)
vi.mock('@/stores/uiStore', () => ({
  uiStore: {
    getState: () => ({
      inputBoxWebBrowsingMode: false,
      sessionKnowledgeBaseMap: {},
    }),
  },
}))

// Mock the mcp controller (avoid MCP server initialization)
vi.mock('@/packages/mcp/controller', () => ({
  mcpController: {
    getAvailableTools: () => ({}),
  },
}))

// Mock router
vi.mock('@/router', () => ({
  router: {
    navigate: vi.fn(),
  },
}))

// Mock tracking
vi.mock('@/utils/track', () => ({
  trackEvent: vi.fn(),
}))

// Export the TestPlatform instance (created automatically by platform/index.ts)
export function getTestPlatform(): TestPlatform {
  return platform as TestPlatform
}

export function resetTestPlatform(): void {
  ;(platform as TestPlatform).clear()
}
