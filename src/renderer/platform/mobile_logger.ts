import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import dayjs from 'dayjs'

const LOG_FILE_NAME = 'chatbox-app.log'
const LOG_DIRECTORY = Directory.Data
const MAX_LOG_SIZE = 5 * 1024 * 1024 // 5MB; rotates above this size
const MAX_LOG_AGE_DAYS = 30 // Log retention days

/**
 * Mobile platform log manager
 * Appends logs to a file using Capacitor Filesystem
 */
export class MobileLogger {
  private static instance: MobileLogger
  private logBuffer: string[] = []
  private flushTimer: NodeJS.Timeout | null = null
  private isInitialized = false

  private constructor() {}

  public static getInstance(): MobileLogger {
    if (!MobileLogger.instance) {
      MobileLogger.instance = new MobileLogger()
    }
    return MobileLogger.instance
  }

  /**
   * Initialize the logging system
   * Check log file size and rotate when necessary
   */
  public async init(): Promise<void> {
    if (this.isInitialized) return

    try {
      // Check whether the log file exists and its size
      await this.checkAndRotateLog()
      this.isInitialized = true
    } catch (error) {
      console.error('Failed to initialize mobile logger:', error)
    }
  }

  /**
   * Check log file size and rotate when necessary
   */
  private async checkAndRotateLog(): Promise<void> {
    try {
      const stat = await Filesystem.stat({
        path: LOG_FILE_NAME,
        directory: LOG_DIRECTORY,
      })

      // Rotate if the log file exceeds the max size
      if (stat.size > MAX_LOG_SIZE) {
        await this.rotateLog()
      }

      // Check the log file's creation time; clear it if older than the retention days
      if (stat.ctime) {
        const logAge = dayjs().diff(dayjs(stat.ctime), 'day')
        if (logAge > MAX_LOG_AGE_DAYS) {
          await this.clearLogs()
        }
      }
    } catch (error) {
      // The file not existing is normal; it's created on the first write
    }
  }

  /**
   * Rotate the log file
   * Rename the current log to a timestamped backup and create a new log file
   */
  private async rotateLog(): Promise<void> {
    try {
      const timestamp = dayjs().format('YYYY-MM-DD_HH-mm-ss')
      const backupName = `chatbox-app-${timestamp}.log`

      // Rename the current log file
      await Filesystem.rename({
        from: LOG_FILE_NAME,
        to: backupName,
        directory: LOG_DIRECTORY,
      })

      // Clean up old backup files
      await this.cleanupOldBackups()
    } catch (error) {
      console.error('Failed to rotate log:', error)
    }
  }

  /**
   * Clean up old backup log files
   */
  private async cleanupOldBackups(): Promise<void> {
    try {
      const result = await Filesystem.readdir({
        path: '',
        directory: LOG_DIRECTORY,
      })

      const logBackups = result.files
        .filter((file) => file.name.startsWith('chatbox-app-') && file.name.endsWith('.log'))
        .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))

      // Keep only the latest 3 backups
      const toDelete = logBackups.slice(3)
      for (const file of toDelete) {
        await Filesystem.deleteFile({
          path: file.name,
          directory: LOG_DIRECTORY,
        })
      }
    } catch (error) {
      console.error('Failed to cleanup old backups:', error)
    }
  }

  /**
   * Log a message
   * @param level the log level
   * @param message the log message
   */
  public log(level: string, message: string): void {
    const timestamp = dayjs().format('YYYY-MM-DD HH:mm:ss.SSS')
    const logEntry = `[${timestamp}] [${level.toUpperCase()}] ${message}\n`

    // Also output to the console
    console.log(`APP_LOG: [${level}] ${message}`)

    // Add to the buffer
    this.logBuffer.push(logEntry)

    // Use delayed batch writes for better performance
    this.scheduleFlush()
  }

  /**
   * Schedule batch writes
   */
  private scheduleFlush(): void {
    if (this.flushTimer) return

    // Delay 500ms before batch writing
    this.flushTimer = setTimeout(() => {
      this.flush()
    }, 500)
  }

  /**
   * Write buffer contents to the file
   */
  private async flush(): Promise<void> {
    this.flushTimer = null

    if (this.logBuffer.length === 0) return

    const content = this.logBuffer.join('')
    this.logBuffer = []

    try {
      await Filesystem.appendFile({
        path: LOG_FILE_NAME,
        data: content,
        directory: LOG_DIRECTORY,
        encoding: Encoding.UTF8,
      })
    } catch (error) {
      // If appending fails (the file may not exist), try creating a new file
      try {
        await Filesystem.writeFile({
          path: LOG_FILE_NAME,
          data: content,
          directory: LOG_DIRECTORY,
          encoding: Encoding.UTF8,
          recursive: true,
        })
      } catch (writeError) {
        console.error('Failed to write log file:', writeError)
      }
    }
  }

  /**
   * Flush the buffer immediately
   */
  public async flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    await this.flush()
  }

  /**
   * Export log content
   * @returns the log file content
   */
  public async exportLogs(): Promise<string> {
    // Ensure all buffered content has been written
    await this.flushNow()

    try {
      const result = await Filesystem.readFile({
        path: LOG_FILE_NAME,
        directory: LOG_DIRECTORY,
        encoding: Encoding.UTF8,
      })
      return result.data as string
    } catch (error) {
      console.error('Failed to read log file:', error)
      return ''
    }
  }

  /**
   * Clear logs
   */
  public async clearLogs(): Promise<void> {
    this.logBuffer = []
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }

    try {
      await Filesystem.deleteFile({
        path: LOG_FILE_NAME,
        directory: LOG_DIRECTORY,
      })
    } catch (error) {
      // Ignore errors when the file doesn't exist
    }
  }

  /**
   * Get the log file path (for debugging)
   */
  public async getLogFilePath(): Promise<string> {
    try {
      const result = await Filesystem.getUri({
        path: LOG_FILE_NAME,
        directory: LOG_DIRECTORY,
      })
      return result.uri
    } catch (error) {
      return ''
    }
  }
}

export default MobileLogger.getInstance()
