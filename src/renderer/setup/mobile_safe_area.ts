// This library solves the display safe-area issue on notched mobile screens, e.g. iPhone X, iPhone 11
// After importing, it sets global CSS variables --mobile-safe-area-inset-top, --mobile-safe-area-inset-bottom, --mobile-safe-area-inset-left, --mobile-safe-area-inset-right
// These variables let you set safe-area padding, margin, etc. in CSS to work around notched-screen display issues
// For the best effect, set viewport-fit=cover in the html meta tag

import { Device } from '@capacitor/device'
import { Keyboard } from '@capacitor/keyboard'
import { SafeArea } from 'capacitor-plugin-safe-area'
import { CHATBOX_BUILD_PLATFORM } from '@/variables'

type SafeAreaInsets = Awaited<ReturnType<typeof SafeArea.getSafeAreaInsets>>['insets']

// Apps targeting API 35+ are drawn edge-to-edge on Android 15+. Older Android still
// lays the window below the system bars, so applying those insets again would double-pad.
const ANDROID_EDGE_TO_EDGE_SDK = 35

let keyboardVisible = false

const applySystemBarInsetsReady = resolveApplySystemBarInsets()

async function resolveApplySystemBarInsets(): Promise<boolean> {
  try {
    const info = await Device.getInfo()
    if (info.platform !== 'android') {
      return true
    }
    return (info.androidSDKVersion ?? 0) >= ANDROID_EDGE_TO_EDGE_SDK
  } catch {
    return CHATBOX_BUILD_PLATFORM !== 'android'
  }
}

function applySafeAreaInsets(insets: SafeAreaInsets, statusBarHeight: number, applySystemBarInsets: boolean) {
  const resolvedInsets = applySystemBarInsets
    ? {
        ...insets,
        top: Math.max(insets.top, statusBarHeight),
        bottom: keyboardVisible ? 0 : insets.bottom,
      }
    : {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      }

  for (const [key, value] of Object.entries(resolvedInsets)) {
    document.documentElement.style.setProperty(`--mobile-safe-area-inset-${key}`, `${value}px`)
  }
}

async function updateSafeAreaInsets(insets?: SafeAreaInsets) {
  const [applySystemBarInsets, { insets: currentInsets }, { statusBarHeight }] = await Promise.all([
    applySystemBarInsetsReady,
    insets ? Promise.resolve({ insets }) : SafeArea.getSafeAreaInsets(),
    SafeArea.getStatusBarHeight(),
  ])

  applySafeAreaInsets(currentInsets, statusBarHeight, applySystemBarInsets)
}

void updateSafeAreaInsets()
void SafeArea.addListener('safeAreaChanged', ({ insets }) => {
  void updateSafeAreaInsets(insets)
})

void Keyboard.addListener('keyboardWillShow', () => {
  keyboardVisible = true
  document.documentElement.style.setProperty(`--mobile-safe-area-inset-bottom`, `0px`)
})

void Keyboard.addListener('keyboardWillHide', () => {
  keyboardVisible = false
  void updateSafeAreaInsets()
})
