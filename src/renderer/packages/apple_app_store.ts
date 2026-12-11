import NiceModal from '@ebay/nice-modal-react'
import { CHATBOX_BUILD_PLATFORM } from '../variables'
import { store as keypairStore } from './keypairs'

// Whether the user has already been prompted to rate the App Store this launch
let hasOpenAppStoreReviewPage = false

export async function tryOpenAppStoreReviewPage() {
  try {
    if (hasOpenAppStoreReviewPage) {
      return
    }
    if (await keypairStore.getItem<boolean>('appStoreRatingClicked')) {
      return
    }
    const lastAppStoreReviewTime = (await keypairStore.getItem<number>('lastAppStoreReviewTime')) || 0
    const now = Date.now()
    if (now - lastAppStoreReviewTime < 1000 * 60 * 60 * 24 * 30) {
      // 30 days
      return
    }
    hasOpenAppStoreReviewPage = true
    await keypairStore.setItem('lastAppStoreReviewTime', now)
    NiceModal.show('app-store-rating')
  } catch (e) {
    console.error(e)
  }
}

// Record App Store rating popup clicks
export async function recordAppStoreRatingClick() {
  await keypairStore.setItem('appStoreRatingClicked', true)
}

let tickCount = 0
export function tickAfterMessageGenerated() {
  if (CHATBOX_BUILD_PLATFORM !== 'ios') {
    return
  }
  tickCount++
  if (tickCount % 4 === 0) {
    tryOpenAppStoreReviewPage()
  }
}
