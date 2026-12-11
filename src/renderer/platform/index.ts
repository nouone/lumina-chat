import { CHATBOX_BUILD_TARGET } from '@/variables'
import { trackBlobWrite } from '../storage/blob-write-tracker'
import DesktopPlatform from './desktop_platform'
import type { Platform } from './interfaces'
import MobilePlatform from './mobile_platform'
import TestPlatform from './test_platform'

function initPlatform(): Platform {
  const platform = createPlatform()
  // Track every blob write at the platform boundary (parsers and remote code call
  // platform.setStoreBlob() directly, bypassing storage.setBlob()), so the
  // orphaned-blob cleanup can protect in-flight blobs whose durable references
  // are not persisted yet. See storage/blob-write-tracker.ts.
  const originalSetStoreBlob = platform.setStoreBlob.bind(platform)
  platform.setStoreBlob = (key: string, value: string) => {
    trackBlobWrite(key)
    return originalSetStoreBlob(key, value)
  }
  return platform
}

function createPlatform(): Platform {
  // Use TestPlatform in the test environment
  if (process.env.NODE_ENV === 'test') {
    return new TestPlatform()
  }
  if (CHATBOX_BUILD_TARGET === 'mobile_app') {
    return new MobilePlatform()
  } else if (typeof window !== 'undefined' && window.electronAPI) {
    return new DesktopPlatform(window.electronAPI)
  } else {
    throw new Error('Lumina Chat must run inside the desktop app or the mobile app.')
  }
}

export default initPlatform()
