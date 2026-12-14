import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import sanitizeFilename from 'sanitize-filename'

const stores = new Map<string, DesktopBlobStore>()

export function desktopBlobStore(directory: string): DesktopBlobStore {
  const path = resolve(directory)
  let store = stores.get(path)
  if (!store) {
    store = new DesktopBlobStore(path)
    stores.set(path, store)
  }
  return store
}

class DesktopBlobStore {
  private readonly leases = new Map<string, { key: string; count: number }>()

  private readonly deleting = new Set<string>()

  constructor(readonly directory: string) {}

  path(key: string): string {
    if (typeof key !== 'string') throw new Error('Invalid resource key')
    const name = sanitizeFilename(key)
    if (!name || name === '.' || name === '..' || name.startsWith('.chatbox-transfer-')) {
      throw new Error('Invalid resource key')
    }
    return join(this.directory, name)
  }

  private identity(key: string): string {
    const path = this.path(key)
    return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path
  }

  retain(key: string): () => void {
    const identity = this.identity(key)
    if (this.deleting.has(identity)) throw new Error('Resource deletion is in progress')
    const active = this.leases.get(identity)
    if (active && active.key !== key) throw new Error('Resource keys share the same storage path')
    const entry = active ?? { key, count: 0 }
    this.leases.set(identity, entry)
    entry.count++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--entry.count === 0) this.leases.delete(identity)
    }
  }

  async read(key: string): Promise<string | null> {
    try {
      return await readFile(this.path(key), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async publish(key: string, candidate: string, exclusive = false): Promise<void> {
    const release = this.retain(key)
    try {
      await mkdir(this.directory, { recursive: true })
      if (exclusive) await link(candidate, this.path(key))
      else await rename(candidate, this.path(key))
    } finally {
      release()
    }
  }

  async write(key: string, content: string): Promise<void> {
    const release = this.retain(key)
    const candidate = join(this.directory, `.chatbox-transfer-${randomUUID()}.partial`)
    try {
      await mkdir(this.directory, { recursive: true })
      const file = await open(candidate, 'wx', 0o600)
      try {
        await file.writeFile(content, 'utf8')
        await file.sync()
      } finally {
        await file.close()
      }
      await this.publish(key, candidate)
    } finally {
      try {
        await rm(candidate, { force: true })
      } finally {
        release()
      }
    }
  }

  async remove(key: string): Promise<void> {
    const identity = this.identity(key)
    if (this.leases.has(identity)) throw new Error('Resource is in use')
    if (this.deleting.has(identity)) return
    this.deleting.add(identity)
    try {
      await rm(this.path(key), { force: true })
    } finally {
      this.deleting.delete(identity)
    }
  }

  async keys(): Promise<string[]> {
    try {
      return (await readdir(this.directory)).filter((name) => !name.startsWith('.chatbox-transfer-'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
}
