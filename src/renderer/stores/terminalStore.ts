import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { safeStorage } from './safeStorage'

/**
 * Application-level terminal state. Global across conversations: sessions are flat metadata,
 * the processes themselves live in the main process. Persisted state is only metadata plus the
 * last layout; sessions flagged autoStart are recreated at launch, nothing else claims a shell
 * survives a restart.
 */

export type TerminalMode = 'normal' | 'collapsed' | 'maximized' | 'hidden'

export interface TerminalSessionMeta {
  id: string
  name: string
  cwd?: string
  /** Command line typed into the shell whenever its process starts. */
  command?: string
  /** When true, the terminal process is (re)created when the app launches. */
  autoStart?: boolean
}

/** Default lower-section height when nothing is persisted yet. */
export const DEFAULT_TERMINAL_HEIGHT = 220
export const DEFAULT_TERMINAL_MIN_HEIGHT = 96
export const DEFAULT_TERMINAL_MAX_HEIGHT = 520
export const COLLAPSED_TERMINAL_HEIGHT = 38

interface TerminalStoreState {
  sessions: TerminalSessionMeta[]
  activeId: string | null
  mode: TerminalMode
  heightPx: number | null
  setActive: (id: string | null) => void
  setMode: (mode: TerminalMode) => void
  setHeightPx: (height: number | null) => void
  addSession: (session: TerminalSessionMeta) => void
  renameSession: (id: string, name: string) => void
  removeSession: (id: string) => void
  updateSession: (
    id: string,
    patch: Partial<Pick<TerminalSessionMeta, 'command' | 'autoStart' | 'cwd'>>
  ) => void
}

export const useTerminalStore = create<TerminalStoreState>()(
  persist(
    (set) => ({
      sessions: [],
      activeId: null,
      mode: 'normal',
      heightPx: null,

      setActive: (id) =>
        set((state) => ({ activeId: id && state.sessions.some((s) => s.id === id) ? id : null })),

      setMode: (mode) => set({ mode }),

      setHeightPx: (heightPx) =>
        set({ heightPx: heightPx === null ? null : Math.round(Math.max(0, heightPx)) || null }),

      addSession: (session) =>
        set((state) => ({
          sessions: [...state.sessions.filter((s) => s.id !== session.id), session],
          activeId: session.id,
        })),

      renameSession: (id, name) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, name: name.trim().slice(0, 64) || s.name } : s
          ),
        })),

      removeSession: (id) =>
        set((state) => {
          const sessions = state.sessions.filter((s) => s.id !== id)
          const activeId = state.activeId === id ? (sessions[0]?.id ?? null) : state.activeId
          return { sessions, activeId }
        }),

      updateSession: (id, patch) =>
        set((state) => ({
          sessions: state.sessions.map((s) => (s.id === id ? { ...s, ...patch } : s)),
        })),
    }),
    {
      name: 'terminal-store',
      partialize: (state) => ({
        sessions: state.sessions,
        activeId: state.activeId,
        mode: state.mode,
        heightPx: state.heightPx,
      }),
      storage: safeStorage,
    }
  )
)

export function clampTerminalHeight(height: number, containerHeight: number, minimumUpper: number) {
  const max = Math.max(DEFAULT_TERMINAL_MIN_HEIGHT, containerHeight - minimumUpper)
  return Math.round(Math.min(Math.max(height, DEFAULT_TERMINAL_MIN_HEIGHT), Math.min(DEFAULT_TERMINAL_MAX_HEIGHT, max)))
}

export function resolveTerminalHeight(
  stored: number | null,
  containerHeight: number,
  minimumUpper: number
): number {
  const h = stored ?? DEFAULT_TERMINAL_HEIGHT
  return clampTerminalHeight(h, containerHeight, minimumUpper)
}
