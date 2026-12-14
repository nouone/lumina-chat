import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopBlobStore } from './desktop-blob-store'

const pendingJobs = new Map<string, Map<string, () => void>>()

/** Native candidates live outside the normal resource directory and its GC. */
export class BackupResourceFiles {
  private readonly blobs

  constructor(private readonly userData: string) {
    this.blobs = desktopBlobStore(join(userData, 'chatbox-blobs'))
  }
  private directory(jobId: string) {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(jobId)) throw new Error('Invalid backup job identity')
    return join(this.userData, 'backup-jobs', jobId)
  }
  private path(jobId: string, key: string) {
    if (typeof key !== 'string' || !key || key.length > 8192) throw new Error('Invalid resource key')
    return join(this.directory(jobId), `${createHash('sha256').update(key).digest('hex')}.candidate`)
  }
  async candidate(jobId: string, key: string): Promise<string> {
    const path = this.path(jobId, key)
    const directory = this.directory(jobId)
    const targetIdentity = createHash('sha256').update(this.blobs.path(key)).digest('hex')
    const ownership = join(directory, `${targetIdentity}.target`)
    const release = this.blobs.retain(key)
    let keep = false
    try {
      await mkdir(directory, { recursive: true })
      try {
        await writeFile(ownership, key, { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if ((await readFile(ownership, 'utf8')) !== key) throw new Error('Resource keys share the same storage path')
      }
      const pending = pendingJobs.get(directory) ?? new Map<string, () => void>()
      if (!pending.has(key)) {
        pending.set(key, release)
        pendingJobs.set(directory, pending)
        keep = true
      }
    } finally {
      if (!keep) release()
    }
    return path
  }
  async publish(jobId: string, key: string): Promise<void> {
    await this.blobs.publish(key, this.path(jobId, key))
  }
  async cleanup(jobId: string): Promise<void> {
    const directory = this.directory(jobId)
    await rm(directory, { recursive: true, force: true })
    for (const release of pendingJobs.get(directory)?.values() ?? []) release()
    pendingJobs.delete(directory)
  }
}
