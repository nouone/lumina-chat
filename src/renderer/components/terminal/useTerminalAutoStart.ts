import { useEffect } from 'react'
import platform from '@/platform'
import { useTerminalStore } from '@/stores/terminalStore'

/**
 * Launch-on-startup for terminal tabs. Sessions flagged autoStart get their process created in
 * the main process when the app launches, even while the terminal panel is hidden, so configured
 * tabs (e.g. a local server launcher) come up with the app. Already-running sessions are left
 * untouched; when a session also carries a command line, the shell types it as part of its start.
 */
export function useTerminalAutoStart(): void {
  useEffect(() => {
    let cancelled = false
    const run = async () => {
      const terminal = platform.terminal
      if (!terminal) return
      const autoSessions = useTerminalStore.getState().sessions.filter((session) => session.autoStart)
      if (autoSessions.length === 0) return
      const live = await terminal.list().catch(() => [])
      if (cancelled) return
      const liveIds = new Set(live.map((entry) => entry.id))
      for (const session of autoSessions) {
        if (liveIds.has(session.id)) continue
        await terminal.create(session.id, session.name, session.cwd, session.command)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [])
}