import { safeStorage } from 'electron'
import { acceptsCredentialBackend, type CredentialEncryption } from './desktop-credential-store'

export const desktopCredentialEncryption: CredentialEncryption = {
  isAvailable: () =>
    safeStorage.isEncryptionAvailable() &&
    acceptsCredentialBackend(
      process.platform,
      process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : ''
    ),
  encrypt: (value) => safeStorage.encryptString(value),
  decrypt: (value) => safeStorage.decryptString(value),
}
