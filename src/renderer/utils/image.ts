import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'

export async function saveImage(category: string, picBase64: string) {
  const storageKey = StorageKeyGenerator.picture(category)
  // Images must be stored in IndexedDB; OpenAI image links expire over time
  await currentBlobStorage.set(storageKey, picBase64)
  return storageKey
}
