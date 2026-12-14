import { app, powerMonitor } from 'electron'
import Store from 'electron-store'
import * as fs from 'fs-extra'
import path from 'path'
import * as defaults from '../shared/defaults'
import type { Config, Settings } from '../shared/types'
import { desktopBlobStore } from './desktop-blob-store'
import { DesktopSettingsAuthority } from './desktop-settings'
import { DesktopCredentialStore, replaceFile } from './desktop-credential-store'
import { desktopCredentialEncryption } from './desktop-credential-encryption'
import {
  parseConfig,
  readSanitizedConfig,
  recoverSanitizedConfig,
  retireHistoricalBackups,
  sanitizeConfig,
  selectLegacyRecovery,
} from './desktop-config-backups'
import { getLogger } from './util'

const logger = getLogger('store-node')

// Keep extraction gated until renderer generation, discovery and testing use main mediation.
const rendererCredentialConsumersReady = false
const promotionMarker = path.join(app.getPath('userData'), 'model-provider-settings-v1')
const protectedSettings = rendererCredentialConsumersReady || fs.existsSync(promotionMarker)
if (rendererCredentialConsumersReady && !fs.existsSync(promotionMarker)) replaceFile(promotionMarker, 'pending')
const pendingPromotion = protectedSettings && fs.readFileSync(promotionMarker, 'utf8') === 'pending'
const configPath = path.resolve(app.getPath('userData'), 'config.json')
const configBackupFilenamePattern = /^config-backup-\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}\.\d{3}Z\.json$/

let legacyRecovery: Record<string, unknown> | undefined
if (fs.existsSync(configPath) && !checkConfigValid(configPath)) {
  logger.error('config.json is invalid.')
  const newestFirst = getBackups()
    .reverse()
    .map(({ filepath }) => filepath)
  const hasPromotedVault = fs.existsSync(path.join(app.getPath('userData'), 'model-provider-credentials'))
  if (pendingPromotion && !hasPromotedVault) {
    // Keep the authoritative historical input in memory until the ciphertext can be read back.
    legacyRecovery = selectLegacyRecovery(newestFirst)
  }
  if (!legacyRecovery) {
    try {
      const restored = recoverSanitizedConfig(configPath, newestFirst, protectedSettings)
      if (restored) logger.info('use backup:', restored)
    } catch {
      logger.error('Could not restore a configuration backup.')
    }
  }
}

// 2) Initialize the store
interface StoreType {
  configVersion: number
  settings: Settings
  configs: Config
  lastShownAboutDialogVersion: string // App version that auto-showed the About dialog on last launch
}
export const store = new Store<StoreType>({
  clearInvalidConfig: true, // Clear the config when the config JSON is invalid
})
logger.info('init store, config path:', store.path)

export const desktopSettings = new DesktopSettingsAuthority(
  {
    read: () => legacyRecovery?.settings ?? store.get('settings'),
    write: (value) => {
      if (protectedSettings && fs.readFileSync(promotionMarker, 'utf8') === 'pending') {
        replaceFile(promotionMarker, 'promoted')
      }
      if (legacyRecovery) {
        store.store = {
          ...store.store,
          ...(sanitizeConfig(legacyRecovery) as Partial<StoreType>),
          settings: value,
        }
        legacyRecovery = undefined
      } else {
        store.set('settings', value)
      }
    },
    isLegacyProfile: () => Number(legacyRecovery?.configVersion ?? store.get('configVersion') ?? 0) < 10,
  },
  protectedSettings ? new DesktopCredentialStore(app.getPath('userData'), desktopCredentialEncryption) : undefined
)

export function startConfigBackups() {
  let timer = setInterval(autoBackup, 10 * 60 * 1000)
  powerMonitor.on('resume', () => {
    clearInterval(timer)
    timer = setInterval(autoBackup, 10 * 60 * 1000)
    void autoBackup()
  })
  powerMonitor.on('suspend', () => clearInterval(timer))
  void autoBackup()
}

async function autoBackup() {
  try {
    if (protectedSettings) {
      if (desktopSettings.read().status !== 'ready') return
      readSanitizedConfig(configPath)
      const inventory = getBackups()
      const baseline =
        inventory.findLast((entry) => {
          try {
            readSanitizedConfig(entry.filepath)
            return true
          } catch {
            return false
          }
        })?.filepath ?? (await backup())
      if (!baseline) return
      if (
        retireHistoricalBackups(
          baseline,
          inventory.map((entry) => entry.filepath)
        ).pending
      ) {
        logger.warn('Historical config backup cleanup is pending.')
        return
      }
    }
    if (needBackup()) await backup()
    await clearBackups()
  } catch {
    logger.error('Automatic config backup or cleanup is pending.')
  }
}

export function getSettings(): Settings {
  return desktopSettings.read().settings
}

export function getConfig(): Config {
  let configs = store.get<'configs'>('configs')
  if (!configs) {
    configs = defaults.newConfigs()
    store.set<'configs'>('configs', configs)
  }
  return configs
}

/**
 * Back up the config file
 */
export async function backup() {
  if (!fs.existsSync(configPath)) {
    logger.error('skip backup because config.json does not exist.')
    return
  }
  if (!checkConfigValid(configPath)) {
    logger.error('skip backup because config.json is invalid.')
    return
  }
  const now = new Date().toISOString().replace(/:/g, '_')
  const backupPath = path.resolve(app.getPath('userData'), `config-backup-${now}.json`)
  try {
    const config = sanitizeConfig(parseConfig(fs.readFileSync(configPath, 'utf8')))
    replaceFile(backupPath, JSON.stringify(config, null, 2))
    readSanitizedConfig(backupPath)
  } catch (err) {
    logger.error('Failed to backup config:', err)
    return
  }
  logger.info('backup config to:', backupPath)
  return backupPath
}

/**
 * Get all backup files, sorted by time
 * @returns backup file info
 */
export function getBackups() {
  const filenames = fs.readdirSync(app.getPath('userData'))
  const backupFilenames = filenames.filter((filename) => filename.startsWith('config-backup-'))
  if (backupFilenames.length === 0) {
    return []
  }
  let backupFileInfos = backupFilenames
    .filter((filename) => {
      if (!configBackupFilenamePattern.test(filename)) {
        logger.warn('Ignoring invalid config backup filename:', filename)
        return false
      }
      return true
    })
    .map((filename) => {
      let dateStr = filename.replace('config-backup-', '').replace('.json', '')
      dateStr = dateStr.replace(/_/g, ':')
      const date = new Date(dateStr)
      return {
        filename,
        filepath: path.resolve(app.getPath('userData'), filename),
        dateMs: date.getTime() || 0,
      }
    })
  backupFileInfos = backupFileInfos.sort((a, b) => a.dateMs - b.dateMs)
  return backupFileInfos
}

/**
 * Check whether a backup is needed
 * @returns whether a backup is needed
 */
export function needBackup() {
  const backups = getBackups()
  if (backups.length === 0) {
    return true
  }
  const lastBackup = backups[backups.length - 1]
  return lastBackup.dateMs < Date.now() - 10 * 60 * 1000 // Back up every 10 minutes
}

/**
 * Clean up backup files:
 * 1. For today and yesterday, keep the last backup of each hour.
 * 2. For the 28 days before yesterday (i.e. 3 to 30 days ago), keep the last backup of each day.
 * 3. Delete all backups older than 30 days.
 */
export async function clearBackups() {
  const backups = getBackups().filter(({ filepath }) => {
    try {
      readSanitizedConfig(filepath)
      return true
    } catch {
      return false
    }
  }) // Already sorted ascending by dateMs
  if (backups.length === 0) {
    return
  }

  const now = new Date()
  const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterdayStartMs = todayStartMs - 24 * 60 * 60 * 1000
  const thirtyDaysAgoStartMs = todayStartMs - 30 * 24 * 60 * 60 * 1000

  const backupsToDelete: { filename: string; filepath: string }[] = []
  const keptHourlyBackups: { [hourKey: string]: { filename: string; filepath: string } } = {} // Key: YYYY-MM-DD-HH
  const keptDailyBackups: { [dateKey: string]: { filename: string; filepath: string } } = {} // Key: YYYY-MM-DD

  for (const backup of backups) {
    const backupDate = new Date(backup.dateMs)
    const dateKey = backupDate.toISOString().slice(0, 10) // YYYY-MM-DD
    const hourKey = `${dateKey}-${backupDate.toISOString().slice(11, 13)}` // YYYY-MM-DD-HH

    if (backup.dateMs < thirtyDaysAgoStartMs) {
      // Older than 30 days: mark for deletion
      backupsToDelete.push({ filename: backup.filename, filepath: backup.filepath })
    } else if (backup.dateMs < yesterdayStartMs) {
      // Between 30 days ago and yesterday (exclusive): keep latest per day
      const existingKept = keptDailyBackups[dateKey]
      if (existingKept) {
        // A backup for this day was already kept; mark the older one for deletion
        backupsToDelete.push(existingKept)
      }
      // Keep the current one (it's the latest encountered for this day so far)
      keptDailyBackups[dateKey] = { filename: backup.filename, filepath: backup.filepath }
    } else {
      // Today or yesterday: keep latest per hour
      const existingKept = keptHourlyBackups[hourKey]
      if (existingKept) {
        // A backup for this hour was already kept; mark the older one for deletion
        backupsToDelete.push(existingKept)
      }
      // Keep the current one (it's the latest encountered for this hour so far)
      keptHourlyBackups[hourKey] = { filename: backup.filename, filepath: backup.filepath }
    }
  }

  // Perform the actual deletions
  if (backupsToDelete.length > 0) {
    logger.info(`Clearing ${backupsToDelete.length} old backup(s)...`)
    try {
      await Promise.all(
        backupsToDelete.map(async (backup) => {
          if (!configBackupFilenamePattern.test(backup.filename)) {
            logger.warn('Skip deleting invalid config backup filename:', backup.filename)
            return
          }
          const expectedPath = path.resolve(app.getPath('userData'), backup.filename)
          if (backup.filepath !== expectedPath) {
            logger.warn('Skip deleting config backup with unexpected path:', backup.filepath)
            return
          }
          const stat = await fs.stat(backup.filepath).catch(() => null)
          if (!stat?.isFile()) {
            logger.warn('Skip deleting config backup because it is not a file:', backup.filepath)
            return
          }
          await fs.unlink(backup.filepath)
          // logger.info('clear backup:', backup.filename) // Log per file might be too verbose
        })
      )
      logger.info('Finished clearing old backups.')
    } catch (err) {
      logger.error('Failed to clear some backups:', err)
    }
  }
}

/**
 * Check whether the config file is valid JSON
 * @returns whether the config file is valid
 */
function checkConfigValid(filepath: string) {
  try {
    parseConfig(fs.readFileSync(filepath, 'utf8'))
  } catch (err) {
    return false
  }
  return true
}

function blobs() {
  return desktopBlobStore(path.join(app.getPath('userData'), 'chatbox-blobs'))
}

export function getStoreBlob(key: string) {
  return blobs().read(key)
}

export function setStoreBlob(key: string, value: string) {
  return blobs().write(key, value)
}

export function delStoreBlob(key: string) {
  return blobs().remove(key)
}

export function listStoreBlobKeys() {
  return blobs().keys()
}
