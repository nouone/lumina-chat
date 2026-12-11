import type { CopilotDetail } from '@shared/types'
import { getDefaultStore } from 'jotai'
import { sessionRepository } from '@/app/renderer-application'
import { collectGlobalResourceReferences } from '@chatbox/core/resources'
import { StorageKey } from '@/storage/StoreStorage'
import { inputBoxPreConstructedMessageFamily } from '@/stores/atoms/uiAtoms'
import { getMetaStorage } from '@/stores/sessionHelpers'
import { settingsStore } from '@/stores/settingsStore'
import platform from '../platform'
import storage from '../storage'
import { getRecentlyWrittenBlobKeys, isBlobRecentlyWritten } from '../storage/blob-write-tracker'

const CLEANABLE_BLOB_PREFIXES = [
  'picture:',
  'file:',
  'parseUrl-',
  'parseFile-',
  'link:',
  'tool-result:',
  'generation-request:',
]

/**
 * Blobs written within this window are treated as in-flight and never deleted:
 * a producer may write a blob before persisting its durable reference (e.g.
 * image generation stores the picture first, then updates the record), and a
 * quota-triggered cleanup can run inside that gap.
 */
const IN_FLIGHT_BLOB_PROTECTION_MS = 10 * 60 * 1000

/**
 * Default overall time budget per cleanup run (quota-recovery path: the user is
 * actively waiting). If the reference scan exceeds it, the run aborts safely
 * without deleting anything; if it expires during deletion, deletion stops
 * early and remaining orphans are reclaimed by a later run.
 */
const DEFAULT_CLEANUP_DEADLINE_MS = 30 * 1000
/** Startup cleanup is not user-blocking, allow a generous budget. */
const STARTUP_CLEANUP_DEADLINE_MS = 5 * 60 * 1000
/** Max continuous work before yielding back to the event loop. */
const WORK_SLICE_MS = 50
/** Delete in small batches (AGENTS.md: chunk bulk storage cleanup on mobile). */
const DELETE_BATCH_SIZE = 25

type CleanupOptions = {
  extraProtectedKeys?: Iterable<string>
  /** Overall time budget for this run. Defaults to DEFAULT_CLEANUP_DEADLINE_MS. */
  deadlineMs?: number
}

interface StartupStorageCleanupOptions {
  sessionMigrationReady: Promise<boolean>
  delayMs?: number
  schedule?: (run: () => void, delayMs: number) => () => void
  cleanup?: () => Promise<unknown>
}

export interface StartupStorageCleanupHandle {
  stop(): void
}

/**
 * Starts the web/mobile startup cleanup after the row migration has drained.
 * The scan never migrates: it deletes nothing while any listed session still
 * needs migration, so running it earlier would only abort.
 */
export function startStartupStorageCleanup(options: StartupStorageCleanupOptions): StartupStorageCleanupHandle {
  const delayMs = options.delayMs ?? 10 * 1000
  const schedule =
    options.schedule ??
    ((run: () => void, delay: number) => {
      const timer = setTimeout(run, delay)
      return () => clearTimeout(timer)
    })
  const cleanup =
    options.cleanup ?? (() => cleanupOrphanedBlobs({ deadlineMs: STARTUP_CLEANUP_DEADLINE_MS }).then(() => undefined))
  let stopped = false
  let cancelPending: (() => void) | null = null

  void options.sessionMigrationReady
    .catch((error: unknown) => {
      console.error('storage_clear: session migration wait failed', error)
    })
    .then((ready) => {
      if (stopped || !ready) return
      cancelPending = schedule(() => {
        cancelPending = null
        void cleanup().catch((error: unknown) => console.error('storage_clear: startup cleanup failed', error))
      }, delayMs)
    })

  return {
    stop(): void {
      stopped = true
      cancelPending?.()
      cancelPending = null
    },
  }
}

/**
 * Attachments and pasted images living in the input box drafts are not referenced by
 * any session yet. They must survive a cleanup triggered while the user is composing
 * (e.g. the storage-quota recovery path), so collect their storage keys here.
 */
function collectDraftAttachmentKeys(): Set<string> {
  const protectedKeys = new Set<string>()
  try {
    const store = getDefaultStore()
    for (const sessionId of inputBoxPreConstructedMessageFamily.getParams?.() ?? []) {
      const draft = store.get(inputBoxPreConstructedMessageFamily(sessionId))
      for (const key of draft.pictureKeys) {
        protectedKeys.add(key)
      }
      for (const preprocessedFile of draft.preprocessedFiles) {
        if (preprocessedFile.storageKey) protectedKeys.add(preprocessedFile.storageKey)
        if (preprocessedFile.rawStorageKey) protectedKeys.add(preprocessedFile.rawStorageKey)
      }
      for (const link of draft.preprocessedLinks) {
        if (link.storageKey) protectedKeys.add(link.storageKey)
      }
      // In-flight preprocessing entries are keyed by the attachment's blob uniqKey
      // (StorageKeyGenerator.fileUniqKey / linkUniqKey), so protecting the status map
      // also protects blobs written by a preprocess that has not completed yet.
      for (const key of Object.keys(draft.preprocessingStatus.files)) {
        if (draft.preprocessingStatus.files[key]) {
          protectedKeys.add(key)
          protectedKeys.add(`${key}_raw`)
        }
      }
      for (const key of Object.keys(draft.preprocessingStatus.links)) {
        if (draft.preprocessingStatus.links[key]) {
          protectedKeys.add(key)
        }
      }
    }
  } catch (error) {
    console.error('storage_clear: failed to collect draft attachment keys', error)
  }
  return protectedKeys
}

async function doCleanupOrphanedBlobs(options?: CleanupOptions): Promise<number> {
  const deadline = Date.now() + (options?.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS)
  // Cooperative time slicing: the reference scan competes with interactive
  // storage reads (switching sessions, sending messages), so yield to the event
  // loop after every WORK_SLICE_MS of continuous work.
  let sliceStart = Date.now()
  const yieldIfNeeded = async () => {
    if (Date.now() - sliceStart >= WORK_SLICE_MS) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      sliceStart = Date.now()
    }
  }

  const allBlobKeys = await storage.getBlobKeys()
  const storageKeys = allBlobKeys.filter((key) => CLEANABLE_BLOB_PREFIXES.some((prefix) => key.startsWith(prefix)))
  if (storageKeys.length === 0) {
    return 0
  }
  const needDeletedSet = new Set<string>(storageKeys)

  // Attachments being preprocessed/drafted, and blobs just written whose persistent references may not yet be on disk, don't need deleting
  for (const key of options?.extraProtectedKeys ?? []) {
    needDeletedSet.delete(key)
  }
  for (const key of collectDraftAttachmentKeys()) {
    needDeletedSet.delete(key)
  }
  for (const key of getRecentlyWrittenBlobKeys(IN_FLIGHT_BLOB_PROTECTION_MS)) {
    needDeletedSet.delete(key)
  }
  if (needDeletedSet.size === 0) return 0

  // Images and files still present in sessions don't need deleting.
  // Must enumerate with getAllIncludingHidden: archived sessions are marked hidden and the pagination API skips them,
  // otherwise archived sessions' attachments would be misjudged as orphans and permanently deleted.
  // meta records are tiny; loading them all at once isn't the main cost. The real cost is loading full session bodies one by one,
  // so yield the event loop per session and bound the whole pass with a total time limit.
  const metaStorage = await getMetaStorage()
  const allSessionsMeta = await metaStorage.getAllIncludingHidden()
  const listedSessionIds = new Set(allSessionsMeta.map((session) => session.id))
  for (const sessionMeta of allSessionsMeta) {
    // Orphan determination must rest on a full scan: a scan timeout can only safely give up (delete nothing)
    // and leave it for the next run to rescan.
    if (Date.now() > deadline) {
      console.warn(
        `storage_clear: reference scan exceeded its time budget (${allSessionsMeta.length} sessions), aborting without deleting`
      )
      return 0
    }
    await yieldIfNeeded()
    // Cleanup doesn't trigger migration: when a session has no committed row (not yet migrated, or row data missing), the whole cleanup pass abandons deletion;
    // unmigrated sessions get upgraded by background migration or by opening the session.
    if (await sessionRepository.requiresSessionMigration({ id: sessionMeta.id })) {
      console.warn(
        `storage_clear: session ${sessionMeta.id} has no row commit (unmigrated or missing), aborting without deleting`
      )
      return 0
    }
    for await (const reference of sessionRepository.iterateSessionResourceReferences(sessionMeta.id)) {
      if (Date.now() > deadline) return 0
      needDeletedSet.delete(reference.storageKey)
      await yieldIfNeeded()
    }
    if (needDeletedSet.size === 0) return 0
  }

  // User/assistant avatars, background images, and custom Copilot icons and backgrounds don't need deleting.
  // A Copilot image's only persistent reference is in StorageKey.MyCopilots; it must be explicitly loaded to be protected.
  const settings = settingsStore.getState().getSettings()
  const copilots = await storage.getItem<CopilotDetail[]>(StorageKey.MyCopilots, [])
  for (const reference of collectGlobalResourceReferences(settings, copilots)) {
    needDeletedSet.delete(reference.storageKey)
  }

  // Image Creator images live in a separate ImageGenerationStorage; blobs still referenced by records need extra exclusion
  try {
    const imageGenStorage = platform.getImageGenerationStorage()
    await imageGenStorage.initialize()
    const total = await imageGenStorage.getTotal()
    let cursor = 0
    const pageSize = 100
    while (cursor < total) {
      if (Date.now() > deadline) {
        console.warn(
          'storage_clear: reference scan exceeded its time budget (image records), aborting without deleting'
        )
        return 0
      }
      await yieldIfNeeded()
      const page = await imageGenStorage.getPage(cursor, pageSize)
      for (const record of page.items) {
        for (const k of record.generatedImages) needDeletedSet.delete(k)
        for (const k of record.referenceImages) needDeletedSet.delete(k)
      }
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
  } catch (e) {
    console.error('storage_clear: failed to scan image generation storage', e)
    return 0
  }

  // Enumerate after the metadata snapshot so a concurrent migration cannot add an
  // identity to the scan's metadata boundary. An unlisted id that still has a legacy
  // record is unmigrated or mid-migration (rows can be published before its metadata),
  // and newly published metadata requires a fresh scan.
  const sessionIds = await sessionRepository.getAllSessionIds()
  const recordIds = new Set(await sessionRepository.listSessionRecordIds())
  for (const id of sessionIds) {
    if (Date.now() > deadline) {
      console.warn(
        `storage_clear: reference scan exceeded its time budget (${sessionIds.length} session identities), aborting without deleting`
      )
      return 0
    }
    await yieldIfNeeded()
    if (listedSessionIds.has(id)) continue
    if (recordIds.has(id) || (await metaStorage.getById(id))) {
      console.warn(
        `storage_clear: session ${id} is outside the metadata snapshot and needs a fresh scan, aborting without deleting`
      )
      return 0
    }
  }

  // Scanning can take a while, and file:<name>-<size>-<mtime> is a deterministic key: during the scan the user re-
  // attaching the same file would turn an old orphan key back into in-use. Re-snapshot the in-memory protection set once before deleting
  // (draft + recent writes, both pure in-memory reads, negligible cost) to narrow this window.
  for (const key of collectDraftAttachmentKeys()) {
    needDeletedSet.delete(key)
  }
  for (const key of getRecentlyWrittenBlobKeys(IN_FLIGHT_BLOB_PROTECTION_MS)) {
    needDeletedSet.delete(key)
  }

  // The delete phase is naturally incremental: orphan status is already established, so batched deletion + early stop on timeout are safe,
  // everything deleted is a real orphan, and the rest is left for the next run.
  let deletedCount = 0
  let processed = 0
  for (const key of needDeletedSet) {
    if (Date.now() > deadline) {
      console.warn(`storage_clear: deletion stopped early by time budget after ${deletedCount} blobs`)
      break
    }
    // Content-addressed blob reuse (generation request definitions) touches
    // the key without rewriting it, so recheck the in-flight window right
    // before each delete instead of only once after the scan.
    if (isBlobRecentlyWritten(key, IN_FLIGHT_BLOB_PROTECTION_MS)) continue
    try {
      await storage.delBlob(key)
      deletedCount++
      totalDeletedCount++
    } catch (e) {
      console.error(`storage_clear: failed to delete blob ${key}`, e)
    }
    if (++processed % DELETE_BATCH_SIZE === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return deletedCount
}

let cleanupQueue: Promise<unknown> = Promise.resolve()
/** Monotonic count of blobs deleted by any cleanup run since startup. */
let totalDeletedCount = 0

/**
 * Remove orphaned attachment/image blobs that are no longer referenced by any
 * session (including hidden/archived ones), draft, avatar/background setting or
 * Image Creator record.
 *
 * Runs are serialized so the startup task and the storage-quota recovery path
 * (see prepareFileAttachment) never scan/delete concurrently. Each run is
 * cooperatively time-sliced and bounded by a deadline: an over-budget scan
 * aborts without deleting; an over-budget deletion stops early (safe — orphan
 * status is established by the completed scan).
 *
 * @returns the number of blobs freed since this call was made — including
 * deletions by queued runs that executed ahead of this one, so concurrent
 * quota-recovery callers still observe the space just freed for them.
 */
export function cleanupOrphanedBlobs(options?: CleanupOptions): Promise<number> {
  const deletedBefore = totalDeletedCount
  const run = cleanupQueue.catch(() => undefined).then(() => doCleanupOrphanedBlobs(options))
  cleanupQueue = run.catch(() => undefined)
  return run.then(() => totalDeletedCount - deletedBefore)
}
