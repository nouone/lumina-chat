import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { MAX_EDIT_FILE_BYTES } from '../shared/file-edits'
import type { RunFileChange, RunRewindResult } from '../shared/run-checkpoints'
import { readRegularFileBytesBounded } from './bounded-file-read'
import { withFileMutation } from './file-mutations'

export interface CheckpointIdentity {
  sessionId: string
  runId: string
  toolCallId: string
}

interface Checkpoint extends CheckpointIdentity {
  path: string
  before: string | null
  after: string
  state: 'prepared' | 'committed' | 'rewinding' | 'restored' | 'expired'
}

type ValidatePath = (target: string) => Promise<boolean>

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function current(target: string, validate: ValidatePath) {
  if (!(await validate(target)) || await realpath(path.dirname(target)) !== path.dirname(target)) {
    throw new Error('Checkpoint path is outside its original scope')
  }
  try {
    const stat = await lstat(target)
    if (!stat.isFile() || await realpath(target) !== target) throw new Error('Checkpoint path was replaced')
    const result = await readRegularFileBytesBounded(target, MAX_EDIT_FILE_BYTES)
    if (!result.success) throw new Error('Checkpoint file is unavailable or too large')
    return { bytes: result.bytes, mode: stat.mode & 0o777, hash: hash(new Uint8Array(result.bytes)) }
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

async function atomicWrite(
  target: string,
  bytes: string | Uint8Array,
  mode: number,
  replace: () => Promise<boolean>
) {
  const stage = path.join(path.dirname(target), `.lumina-${randomUUID()}.tmp`)
  const handle = await open(stage, 'wx', mode)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (await replace()) await rename(stage, target)
    else await link(stage, target)
  } finally {
    await unlink(stage).catch((error: unknown) => {
      if (!missing(error)) throw error
    })
  }
}

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const MAX_JOURNAL_BYTES = 2 * 1024 ** 3

export class FileCheckpoints {
  private lastTime = 0
  private readonly deletedSessions = new Set<string>()

  constructor(private readonly directory: string) {}

  private save(entry: string, checkpoint: Checkpoint) {
    return atomicWrite(entry, JSON.stringify(checkpoint), 0o600, async () => true)
  }

  private async entries() {
    const names = await readdir(this.directory).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })
    return names.filter((name) => name.endsWith('.json')).sort()
  }

  private async load(entry: string): Promise<Checkpoint | undefined> {
    try {
      return JSON.parse(await readFile(entry, 'utf8')) as Checkpoint
    } catch (error) {
      if (!missing(error)) throw error
    }
  }

  private async prune(reserve = 0) {
    const names = await this.entries()
    let bytes = reserve
    const files = []
    for (const name of names) {
      const entry = path.join(this.directory, name)
      const size = (await lstat(entry)).size
      bytes += size
      files.push({ name, entry, size })
    }
    const cutoff = Date.now() - RETENTION_MS
    for (const file of files) {
      if (Number(file.name.split('-')[0]) >= cutoff && bytes <= MAX_JOURNAL_BYTES) break
      const checkpoint = await this.load(file.entry)
      if (!checkpoint || checkpoint.state === 'expired') continue
      const expired: Checkpoint = { ...checkpoint, before: null, state: 'expired' }
      await this.save(file.entry, expired)
      bytes += Buffer.byteLength(JSON.stringify(expired)) - file.size
    }
    if (bytes > MAX_JOURNAL_BYTES) throw new Error('Checkpoint journal is full')
    return Number(names.at(-1)?.split('-')[0] ?? 0)
  }

  async purgeSession(sessionId: string): Promise<void> {
    this.deletedSessions.add(sessionId)
    await withFileMutation(this.directory, async () => {
      for (const name of await this.entries()) {
        const entry = path.join(this.directory, name)
        if ((await this.load(entry))?.sessionId === sessionId) await unlink(entry)
      }
    })
  }

  /** The managed writer holds the canonical path's mutation lock. */
  async write(
    identity: CheckpointIdentity,
    target: string,
    content: string,
    validate: ValidatePath,
    expectedText?: string
  ): Promise<void> {
    const before = await current(target, validate)
    if (expectedText !== undefined && before?.bytes.toString('utf8') !== expectedText) {
      throw new Error('File changed before checkpoint preparation')
    }
    const bytes = new TextEncoder().encode(content)
    if (bytes.length > MAX_EDIT_FILE_BYTES) throw new Error('Checkpoint write exceeds the file size limit')
    const after = hash(bytes)
    if (before?.hash === after) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const checkpoint: Checkpoint = {
      ...identity,
      path: target,
      before: before?.bytes.toString('base64') ?? null,
      after,
      state: 'prepared',
    }
    await withFileMutation(this.directory, async () => {
      if (this.deletedSessions.has(identity.sessionId)) throw new Error('Checkpoint session was deleted')
      const newest = await this.prune(Buffer.byteLength(JSON.stringify(checkpoint)) + 16)
      this.lastTime = Math.max(Date.now(), this.lastTime + 1, newest + 1)
      const entry = path.join(this.directory, [String(this.lastTime), randomUUID()].join('-') + '.json')
      await this.save(entry, checkpoint)
      await atomicWrite(target, bytes, before?.mode ?? 0o666, async () => {
        if ((await current(target, validate))?.hash !== before?.hash) throw new Error('File changed before write')
        return before !== null
      })
      if ((await current(target, validate))?.hash !== after) throw new Error('File changed during write')
      await this.save(entry, { ...checkpoint, state: 'committed' })
    })
  }

  /** Per-file changes of one run. The run's first touch of a path decides edited vs created. */
  async changesForRun(runId: string): Promise<RunFileChange[]> {
    const kinds = new Map<string, RunFileChange['kind']>()
    for (const name of await this.entries()) {
      const checkpoint = await this.load(path.join(this.directory, name))
      if (checkpoint?.runId !== runId || kinds.has(checkpoint.path)) continue
      kinds.set(checkpoint.path, checkpoint.before === null ? 'created' : 'edited')
    }
    return [...kinds].map(([file, kind]) => ({ path: file, kind }))
  }

  /** Rewinds a whole run across its sessions, resolving a path guard per checkpoint session. */
  async rewindRun(runId: string, guardFor: (sessionId: string) => ValidatePath): Promise<RunRewindResult> {
    const sessions = new Set<string>()
    for (const name of await this.entries()) {
      const checkpoint = await this.load(path.join(this.directory, name))
      if (checkpoint?.runId === runId) sessions.add(checkpoint.sessionId)
    }
    const merged = { restored: new Set<string>(), conflicts: new Set<string>(), unavailable: new Set<string>() }
    for (const sessionId of sessions) {
      const result = await this.rewind(sessionId, runId, guardFor(sessionId))
      for (const file of result.restored) merged.restored.add(file)
      for (const file of result.conflicts) merged.conflicts.add(file)
      for (const file of result.unavailable) merged.unavailable.add(file)
    }
    return { restored: [...merged.restored], conflicts: [...merged.conflicts], unavailable: [...merged.unavailable] }
  }

  async rewind(sessionId: string, runId: string, validate: ValidatePath) {
    const restored = new Set<string>()
    const conflicts = new Set<string>()
    const unavailable = new Set<string>()
    await withFileMutation(this.directory, () => this.prune())
    for (const name of (await this.entries()).reverse()) {
      const entry = path.join(this.directory, name)
      const checkpoint = await this.load(entry)
      if (!checkpoint || checkpoint.runId !== runId || checkpoint.sessionId !== sessionId) continue
      if (conflicts.has(checkpoint.path) || unavailable.has(checkpoint.path)) continue
      const target = checkpoint.path
      await withFileMutation(target, () => withFileMutation(this.directory, async () => {
        const latest = await this.load(entry)
        if (!latest || latest.state === 'restored' || this.deletedSessions.has(sessionId)) return
        if (latest.state === 'expired') {
          unavailable.add(target)
          return
        }
        try {
          const before = latest.before === null ? null : new Uint8Array(Buffer.from(latest.before, 'base64'))
          const beforeHash = before === null ? undefined : hash(before)
          const actual = await current(target, validate)
          if (latest.state !== 'committed' && actual?.hash === beforeHash) {
            if (latest.state === 'rewinding') restored.add(target)
          } else {
            if (actual?.hash !== latest.after) throw new Error('File changed since checkpoint')
            await this.save(entry, { ...latest, state: 'rewinding' })
            const checkUnchanged = async () => {
              if ((await current(target, validate))?.hash !== latest.after) throw new Error('File changed before rewind')
              return true
            }
            if (before === null) {
              await checkUnchanged()
              await unlink(target)
            } else {
              await atomicWrite(target, before, actual.mode, checkUnchanged)
            }
            restored.add(target)
          }
          await this.save(entry, { ...latest, state: 'restored' })
        } catch {
          conflicts.add(target)
        }
      }))
    }
    return { restored: [...restored], conflicts: [...conflicts], unavailable: [...unavailable] }
  }
}
