import type { SessionMeta, SessionMetaRecord } from '../types/session'

export function uniqueSessionRecords<T extends { id: string }>(records: T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const record of records) {
    if (seen.has(record.id)) {
      continue
    }
    seen.add(record.id)
    unique.push(record)
  }
  return unique
}

/**
 * Session list ordering shared by the renderer sidebar and the native mobile
 * drawer: hidden sessions are dropped, starred sessions pin to the top, the
 * rest reverse to newest-first.
 */
export function sortSessions<T extends Pick<SessionMeta, 'hidden' | 'starred'>>(sessions: T[]): T[] {
  const reversed: T[] = []
  const pinned: T[] = []
  for (const sess of sessions) {
    // Skip hidden sessions (e.g., migrated picture sessions)
    if (sess.hidden) {
      continue
    }
    if (sess.starred) {
      pinned.push(sess)
      continue
    }
    reversed.unshift(sess)
  }
  return pinned.concat(reversed)
}

/**
 * Display group of a session in the list: pinned sessions first, then one group
 * per folder in folder order, then unfiled sessions. A `folderId` that names no
 * current folder (the folder was deleted) falls back to the unfiled group, so
 * deleting a folder never has to rewrite the sessions it contained.
 */
export type SessionListGroup = { kind: 'pinned' } | { kind: 'folder'; folderId: string } | { kind: 'unfiled' }

export function getSessionListGroup(
  session: Pick<SessionMeta, 'starred' | 'folderId'>,
  folderIds: readonly string[]
): SessionListGroup {
  if (session.starred) return { kind: 'pinned' }
  if (session.folderId && folderIds.includes(session.folderId)) return { kind: 'folder', folderId: session.folderId }
  return { kind: 'unfiled' }
}

/** Position of the session's display group; lower ranks are listed first. */
export function getSessionListGroupRank(
  session: Pick<SessionMeta, 'starred' | 'folderId'>,
  folderIds: readonly string[]
): number {
  if (session.starred) return 0
  const folderIndex = session.folderId ? folderIds.indexOf(session.folderId) : -1
  return folderIndex >= 0 ? folderIndex + 1 : folderIds.length + 1
}

export function areSessionsInSameListGroup(
  first: Pick<SessionMeta, 'starred' | 'folderId'> | undefined,
  second: Pick<SessionMeta, 'starred' | 'folderId'> | undefined,
  folderIds: readonly string[]
): boolean {
  return (
    first !== undefined &&
    second !== undefined &&
    getSessionListGroupRank(first, folderIds) === getSessionListGroupRank(second, folderIds)
  )
}

/** Sessions a collapsed folder hides from view, dropped from a display-ordered list. */
export function excludeCollapsedFolderSessions<T extends Pick<SessionMeta, 'starred' | 'folderId'>>(
  sessions: T[],
  folderIds: readonly string[],
  collapsedFolderIds: readonly string[]
): T[] {
  if (collapsedFolderIds.length === 0) return sessions
  return sessions.filter((session) => {
    const group = getSessionListGroup(session, folderIds)
    return group.kind !== 'folder' || !collapsedFolderIds.includes(group.folderId)
  })
}

/**
 * Each chat's last activity (`lastAccessedAt`, else `createdAt`) as it stood when this
 * process first sorted the list: the list opens in recent-activity order, then stays put
 * for the rest of the app run. Chats created later sort by their creation time, so they
 * land on top.
 */
const launchActivity = new Map<string, number>()
let launchActivityTaken = false

function captureLaunchActivity(sessions: readonly Pick<SessionMetaRecord, 'id' | 'lastAccessedAt'>[]): void {
  if (launchActivityTaken) return
  launchActivityTaken = true
  for (const session of sessions) {
    if (session.lastAccessedAt !== undefined) launchActivity.set(session.id, session.lastAccessedAt)
  }
}

function activityOf(session: Pick<SessionMetaRecord, 'id' | 'createdAt'>): number {
  return Math.max(launchActivity.get(session.id) ?? 0, session.createdAt)
}

/** Test hook: forget the launch snapshot so the next sort takes a new one. */
export function resetSessionLaunchActivityForTests(): void {
  launchActivity.clear()
  launchActivityTaken = false
}

/**
 * Sort session meta records in display order: grouped by `getSessionListGroupRank`
 * (pinned, folders in the given order, unfiled), then by last activity at launch, newest
 * first (sortOrder descending as the tie-break, so rows that predate createdAt keep a
 * stable order). The order is fixed for the life of the app run: opening or using a chat
 * never moves it. Filters out hidden
 * sessions. Shared by the renderer SessionMetaStorage, the native SQLite
 * session repository and the list cache, so paginated storage reads and cache
 * patches agree on one order.
 *
 * Not interchangeable with `sortSessions` above: that one orders legacy
 * in-memory session arrays by insertion order (no createdAt field); this one
 * is for persisted SessionMetaRecord lists where drag-reorder writes
 * sortOrder.
 */
export function sortSessionRecords(
  sessions: SessionMetaRecord[],
  folderIds: readonly string[] = []
): SessionMetaRecord[] {
  captureLaunchActivity(sessions)
  return sessions.filter((s) => !s.hidden).sort((a, b) => compareSessionRecords(a, b, folderIds))
}

/** Display order of `sortSessionRecords`: group rank, then last activity at launch descending. */
export function compareSessionRecords(
  a: Pick<SessionMetaRecord, 'id' | 'starred' | 'folderId' | 'sortOrder' | 'createdAt'>,
  b: Pick<SessionMetaRecord, 'id' | 'starred' | 'folderId' | 'sortOrder' | 'createdAt'>,
  folderIds: readonly string[]
): number {
  const rankDelta = getSessionListGroupRank(a, folderIds) - getSessionListGroupRank(b, folderIds)
  if (rankDelta !== 0) return rankDelta
  const activityDelta = activityOf(b) - activityOf(a)
  if (activityDelta !== 0) return activityDelta
  return b.sortOrder - a.sortOrder
}

function isSameListPosition(a: SessionMetaRecord, b: SessionMetaRecord): boolean {
  return a.starred === b.starred && a.folderId === b.folderId && a.sortOrder === b.sortOrder
}

/**
 * Applies a written record to `records`, a list in `sortSessionRecords` order,
 * in place: replaced where it stands when its position is unchanged, otherwise
 * moved to its new position, and removed when it is hidden.
 */
export function applySortedSessionRecord(
  records: SessionMetaRecord[],
  record: SessionMetaRecord,
  folderIds: readonly string[]
): void {
  const index = records.findIndex((item) => item.id === record.id)
  if (index >= 0) {
    if (!record.hidden && isSameListPosition(records[index], record)) {
      records[index] = record
      return
    }
    records.splice(index, 1)
  }
  if (record.hidden) return
  // Insert after the last record that sorts no later than `record`, so equal
  // createdAt ties keep insertion order instead of clustering at a boundary.
  let insertAt = 0
  while (insertAt < records.length && compareSessionRecords(records[insertAt], record, folderIds) <= 0) insertAt += 1
  records.splice(insertAt, 0, record)
}

/**
 * The session listed directly after `before` in the display group of `group`,
 * among `records` (all visible sessions), skipping `excludeId`. Loaded list
 * pages can end inside a group, so a drop at the end of the loaded rows needs
 * the stored successor to land between the right neighbors.
 */
export function findGroupSuccessor<
  T extends Pick<SessionMetaRecord, 'id' | 'starred' | 'folderId' | 'sortOrder' | 'hidden'>,
>(
  records: readonly T[],
  before: Pick<SessionMetaRecord, 'sortOrder'>,
  group: Pick<SessionMeta, 'starred' | 'folderId'>,
  excludeId: string,
  folderIds: readonly string[]
): T | undefined {
  let successor: T | undefined
  for (const record of records) {
    if (record.id === excludeId || record.hidden || record.sortOrder >= before.sortOrder) continue
    if (!areSessionsInSameListGroup(record, group, folderIds)) continue
    if (!successor || record.sortOrder > successor.sortOrder) successor = record
  }
  return successor
}
