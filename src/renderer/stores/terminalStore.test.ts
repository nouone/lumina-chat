// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { useTerminalStore, DEFAULT_TERMINAL_HEIGHT } from './terminalStore'

const reset = () =>
  useTerminalStore.setState({
    sessions: [],
    activeId: null,
    mode: 'normal',
    heightPx: null,
  })

describe('terminal store', () => {
  beforeEach(() => {
    reset()
    try {
      window.localStorage.removeItem('terminal-store')
    } catch {
      // ignore
    }
  })

  it('starts empty with a default layout', () => {
    const state = useTerminalStore.getState()
    expect(state.sessions).toEqual([])
    expect(state.activeId).toBeNull()
    expect(state.mode).toBe('normal')
    expect(state.heightPx).toBeNull()
  })

  it('adds a session, makes it active and falls back when the active one goes away', () => {
    useTerminalStore.getState().addSession({ id: 'a', name: 'Shell 1' })
    expect(useTerminalStore.getState().activeId).toBe('a')

    useTerminalStore.getState().addSession({ id: 'b', name: 'Shell 2' })
    expect(useTerminalStore.getState().activeId).toBe('b')

    useTerminalStore.getState().removeSession('b')
    const state = useTerminalStore.getState()
    expect(state.sessions.map((s) => s.id)).toEqual(['a'])
    expect(state.activeId).toBe('a')

    useTerminalStore.getState().removeSession('a')
    expect(useTerminalStore.getState().activeId).toBeNull()
    expect(useTerminalStore.getState().sessions).toEqual([])
  })

  it('renames a session, ignoring empty input', () => {
    useTerminalStore.getState().addSession({ id: 'a', name: 'Shell 1' })
    useTerminalStore.getState().renameSession('a', 'server logs')
    expect(useTerminalStore.getState().sessions[0].name).toBe('server logs')

    useTerminalStore.getState().renameSession('a', '   ')
    expect(useTerminalStore.getState().sessions[0].name).toBe('server logs')
  })

  it('updates launch config on a session', () => {
    useTerminalStore.getState().addSession({ id: 'a', name: 'run-lamina' })
    useTerminalStore.getState().updateSession('a', {
      command: 'H:\\strata\\lamina\\run-ai-mtp.bat',
      autoStart: true,
    })
    const session = useTerminalStore.getState().sessions[0]
    expect(session.command).toBe('H:\\strata\\lamina\\run-ai-mtp.bat')
    expect(session.autoStart).toBe(true)

    useTerminalStore.getState().updateSession('a', { command: undefined, autoStart: false })
    const updated = useTerminalStore.getState().sessions[0]
    expect(updated.command).toBeUndefined()
    expect(updated.autoStart).toBe(false)
  })

  it('setActive refuses unknown ids', () => {
    useTerminalStore.getState().addSession({ id: 'a', name: 'Shell 1' })
    useTerminalStore.getState().setActive('nope')
    expect(useTerminalStore.getState().activeId).toBeNull()
  })

  it('height clamps to a non-negative integer or resets to null', () => {
    useTerminalStore.getState().setHeightPx(480)
    expect(useTerminalStore.getState().heightPx).toBe(480)

    useTerminalStore.getState().setHeightPx(null)
    expect(useTerminalStore.getState().heightPx).toBeNull()

    useTerminalStore.getState().setHeightPx(-5)
    expect(useTerminalStore.getState().heightPx).toBeNull()
  })

  it('only keeps the last layout, not live session state', () => {
    useTerminalStore.getState().addSession({ id: 'a', name: 'Shell 1', cwd: 'C:\\' })
    useTerminalStore.getState().setMode('collapsed')
    expect(useTerminalStore.getState().mode).toBe('collapsed')

    const raw = window.localStorage.getItem('terminal-store')
    expect(raw).toBeTruthy()
    const persisted = JSON.parse(raw ?? '{}')
    expect(persisted.state.mode).toBe('collapsed')
    // no PTY state leaks into persistence
    expect(persisted.state.sessions[0].id).toBe('a')
    expect(persisted.state.sessions[0].pty).toBeUndefined()
  })

  it('falls back to a sane default height', () => {
    expect(DEFAULT_TERMINAL_HEIGHT).toBeGreaterThan(0)
  })
})
