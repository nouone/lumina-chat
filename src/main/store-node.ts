import { app, powerMonitor } from 'electron'
import Store from 'electron-store'
import * as fs from 'fs-extra'
import path from 'path'
import sanitizeFilename from 'sanitize-filename'
import * as defaults from '../shared/defaults'
import type { Config, Settings } from '../shared/types'
import { getLogger } from './util'

const logger = getLogger('store-node')

const configPath = path.resolve(app.getPath('userData'), 'config.json')
const configBackupFilenamePattern = /^config-backup-\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}\.\d{3}Z\.json$/

// 1) Check whether the config file is valid
// If the config file is invalid, use the latest backup
if (fs.existsSync(configPath) && !checkConfigValid(configPath)) {
  logger.error('config.json is invalid.')
  const backups = getBackups()
  if (backups.length > 0) {
    // Keep trying the latest backup until one succeeds
    for (let i = backups.length - 1; i >= 0; i--) {
      const backup = backups[i]
      if (checkConfigValid(backup.filepath)) {
        fs.copySync(backup.filepath, configPath)
        logger.info('use backup:', backup.filepath)
        break
      }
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

// 3) Start auto backup: back up every 10 minutes and clean up extra backup files automatically
autoBackup()
let autoBackupTimer = setInterval(autoBackup, 10 * 60 * 1000)
powerMonitor.on('resume', () => {
  clearInterval(autoBackupTimer)
  autoBackupTimer = setInterval(autoBackup, 10 * 60 * 1000)
})
powerMonitor.on('suspend', () => {
  clearInterval(autoBackupTimer)
})
async function autoBackup() {
  try {
    if (needBackup()) {
      const filename = await backup()
      if (filename) {
        logger.info('auto backup:', filename)
      }
    }
    await clearBackups()
  } catch (err) {
    logger.error('auto backup error:', err)
  }
}

export function getSettings(): Settings {
  const settings = store.get<'settings'>('settings')
  if (settings === undefined) {
    return defaults.settings()
  }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    // Keep the persisted value intact for recovery, and do not infer telemetry consent from invalid settings.
    return { ...defaults.settings(), allowReportingAndTracking: false }
  }
  return settings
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
    await fs.copy(configPath, backupPath)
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
  const backups = getBackups() // Already sorted ascending by dateMs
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
    JSON.parse(fs.readFileSync(filepath, 'utf8'))
  } catch (err) {
    return false
  }
  return true
}

export async function getStoreBlob(key: string) {
  const filename = path.resolve(app.getPath('userData'), 'chatbox-blobs', sanitizeFilename(key))
  const exists = await fs.pathExists(filename)
  if (!exists) {
    return null
  }
  return fs.readFile(filename, { encoding: 'utf-8' })
}

export async function setStoreBlob(key: string, value: string) {
  const filename = path.resolve(app.getPath('userData'), 'chatbox-blobs', sanitizeFilename(key))
  await fs.ensureDir(path.dirname(filename))
  return fs.writeFile(filename, value, { encoding: 'utf-8' })
}

export async function delStoreBlob(key: string) {
  const filename = path.resolve(app.getPath('userData'), 'chatbox-blobs', sanitizeFilename(key))
  const exists = await fs.pathExists(filename)
  if (!exists) {
    return
  }
  await fs.remove(filename)
}

export async function listStoreBlobKeys() {
  const dir = path.resolve(app.getPath('userData'), 'chatbox-blobs')
  const exists = await fs.pathExists(dir)
  if (!exists) {
    return []
  }
  return fs.readdir(dir)
}
