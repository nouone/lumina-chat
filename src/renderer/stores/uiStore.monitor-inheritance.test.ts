// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SESSION_PANEL, migrateUiStorePersisted, uiStore } from './uiStore'

// The provider monitor carries over between chats through one app-wide flag:
// a chat with no explicit panel state follows `lastMonitorOpen`, and any
// explicit open/close in a chat wins over it.
describe('monitor inheritance', () => {
  beforeEach(() => {
    uiStore.setState({ sessionPanels: {}, lastMonitorOpen: false })
    localStorage.removeItem('ui-store')
  })

  it('starts closed and flips with setLastMonitorOpen', () => {
    expect(uiStore.getState().lastMonitorOpen).toBe(false)
    uiStore.getState().setLastMonitorOpen(true)
    expect(uiStore.getState().lastMonitorOpen).toBe(true)
  })

  it('persists the per-chat panel states and the last monitor state', () => {
    uiStore.getState().setLastMonitorOpen(true)
    uiStore.getState().openSessionPanel('s1', 'web', 't9')
    const persisted = JSON.parse(localStorage.getItem('ui-store') ?? '{}')
    expect(persisted.state?.lastMonitorOpen).toBe(true)
    expect(persisted.state?.sessionPanels?.s1).toMatchObject({ open: true, tab: 'web', webTab: 't9' })
  })

  it('records an explicit close for a chat open only through inheritance', () => {
    uiStore.getState().setLastMonitorOpen(true)
    // Chat 's2' has no entry: it renders open via inheritance. Closing it must
    // store an explicit closed state so the carry-over cannot reopen it.
    uiStore.getState().closeSessionPanel('s2')
    expect(uiStore.getState().sessionPanels.s2).toMatchObject({ ...DEFAULT_SESSION_PANEL, open: false })
    // The app-wide flag follows the close, and later flips never resurrect s2.
    expect(uiStore.getState().lastMonitorOpen).toBe(false)
    uiStore.getState().setLastMonitorOpen(true)
    expect(uiStore.getState().sessionPanels.s2).toMatchObject({ open: false })
  })

  it('leaves explicit per-chat states untouched when the flag flips', () => {
    uiStore.getState().openSessionPanel('s1', 'settings')
    uiStore.getState().closeSessionPanel('s1')
    uiStore.getState().setLastMonitorOpen(true)
    uiStore.getState().setLastMonitorOpen(false)
    expect(uiStore.getState().sessionPanels.s1).toMatchObject({ open: false, tab: 'settings' })
  })

  it('does not let the model-driven reveal flip the app-wide flag', () => {
    // revealSessionWebTab opens the panel for a reading tab without a user
    // action; the carry-over flag must stay as it was.
    uiStore.getState().setLastMonitorOpen(false)
    uiStore.getState().revealSessionWebTab('s3', 't1')
    expect(uiStore.getState().sessionPanels.s3).toMatchObject({ open: true, tab: 'web', webTab: 't1' })
    expect(uiStore.getState().lastMonitorOpen).toBe(false)
  })
})

// The old global pin flag became the last monitor state on upgrade; the stale
// keys must not survive the migration.
describe('persisted-state migration from the pin flag', () => {
  it('maps a saved pin=true to lastMonitorOpen and drops the old keys', () => {
    const migrated = migrateUiStorePersisted<Record<string, unknown>>({
      monitorPinned: true,
      lastActiveSessionId: 's9',
      widthFull: true,
    })
    expect(migrated.lastMonitorOpen).toBe(true)
    expect(migrated).not.toHaveProperty('monitorPinned')
    expect(migrated).not.toHaveProperty('lastActiveSessionId')
    expect(migrated.widthFull).toBe(true)
  })

  it('maps pin=false without inventing an open state and keeps a newer flag', () => {
    const fromUnpinned = migrateUiStorePersisted<Record<string, unknown>>({
      monitorPinned: false,
      lastActiveSessionId: '',
    })
    expect(fromUnpinned.lastMonitorOpen).toBeUndefined()
    const newer = migrateUiStorePersisted<Record<string, unknown>>({ monitorPinned: true, lastMonitorOpen: false })
    expect(newer.lastMonitorOpen).toBe(false)
  })

  it('passes non-objects through untouched', () => {
    expect(migrateUiStorePersisted(undefined)).toBeUndefined()
    expect(migrateUiStorePersisted('x')).toBe('x')
  })
})