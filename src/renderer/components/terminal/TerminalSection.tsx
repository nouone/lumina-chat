import '@xterm/xterm/css/xterm.css'
import { Button, Group, Modal, Stack, TextInput } from '@mantine/core'
import { IconChevronDown, IconChevronUp, IconMaximize, IconMinimize, IconPlus, IconPower, IconX } from '@tabler/icons-react'
import { useTranslation } from 'react-i18next'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { getOrCreateTerminalRuntime, disposeTerminalRuntime, ensureTerminalDataSubscription, detachTerminalContainer, syncTerminalContainer, instances_lookup } from './terminalRuntime'
import { useTerminalLayout, TERMINAL_COLLAPSED_HEIGHT, TERMINAL_MIN_UPPER_HEIGHT } from './useTerminalLayout'
import platform from '@/platform'
import * as toastActions from '@/stores/toastActions'
import { useTerminalStore, type TerminalMode, type TerminalSessionMeta } from '@/stores/terminalStore'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { ICON_SIZE, ICON_STROKE_WIDTH, IconButton } from '@/components/common/IconButton'

/**
 * The lower section of the right-hand panel: one strip of named sessions, add/close/rename
 * controls, and one xterm view per the active session. The session meta and layout are global
 * (see `terminalStore`); the processes live in the main process, one per terminal.
 */

function useTerminalActions() {
  const addSession = useTerminalStore((s) => s.addSession)
  const renameSession = useTerminalStore((s) => s.renameSession)
  const removeSession = useTerminalStore((s) => s.removeSession)
  const setActive = useTerminalStore((s) => s.setActive)
  const sessions = useTerminalStore((s) => s.sessions)

  const createSession = useCallback(async () => {
    const terminal = platform.terminal
    if (!terminal) return
    const id = crypto.randomUUID()
    const name = `Shell ${sessions.length + 1}`
    const info = await terminal.create(id, name, undefined)
    if (!info) {
      toastActions.add('Could not start a terminal')
      return
    }
    addSession({ id: info.id, name: info.name, cwd: info.cwd })
  }, [addSession, sessions.length])

  const killSession = useCallback(
    async (id: string) => {
      const terminal = platform.terminal
      if (terminal) await terminal.kill(id)
      disposeTerminalRuntime(id)
      removeSession(id)
    },
    [removeSession]
  )

  const rename = useCallback(
    async (id: string, name: string) => {
      const trimmed = name.trim()
      if (!trimmed) return
      const meta = useTerminalStore.getState().sessions.find((s) => s.id === id)
      if (!meta || meta.name === trimmed) return
      renameSession(id, trimmed)
      const terminal = platform.terminal
      if (terminal) await terminal.rename(id, trimmed)
    },
    [renameSession]
  )

  const activate = useCallback(
    (id: string) => {
      setActive(id)
    },
    [setActive]
  )

  return { createSession, killSession, rename, activate, sessions }
}

function SessionChip({
  session,
  active,
  onActivate,
  onRename,
  onKill,
  onConfigure,
  onToggleAutoStart,
  onDoubleClick,
}: {
  session: TerminalSessionMeta
  active: boolean
  onActivate: () => void
  onRename: (name: string) => void
  onKill: () => void
  onConfigure: () => void
  onToggleAutoStart: () => void
  onDoubleClick?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(session.name)

  useEffect(() => {
    if (!editing) setDraft(session.name)
  }, [session.name, editing])

  const commit = () => {
    setEditing(false)
    if (draft.trim() && draft.trim() !== session.name) onRename(draft.trim())
  }

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        className="h-8 w-28 min-w-0 rounded-md border border-solid border-chatbox-border-primary bg-chatbox-background-primary px-1 text-xs text-chatbox-tint-primary outline-none focus-visible:ring-2 focus-visible:ring-chatbox-border-brand"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit()
          if (event.key === 'Escape') {
            setDraft(session.name)
            setEditing(false)
          }
        }}
        onClick={(event) => event.stopPropagation()}
      />
    )
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={active}
      title={
        session.command
          ? `${session.name}: ${session.command} (right-click to edit)`
          : `${session.name} (right-click for launch settings)`
      }
      data-testid={`session-chip-${session.id}`}
      onClick={onActivate}
      onContextMenu={(event) => {
        event.preventDefault()
        onConfigure()
      }}
      onDoubleClick={() => {
        setDraft(session.name)
        setEditing(true)
        onDoubleClick?.()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onActivate()
        }
      }}
      className={`group flex h-8 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md border border-solid ps-2 pe-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-chatbox-border-brand ${
        active
          ? 'border-chatbox-border-primary bg-chatbox-background-primary font-medium text-chatbox-tint-primary'
          : 'border-transparent text-chatbox-tint-secondary hover:bg-chatbox-background-gray-secondary'
      }`}
    >
      {session.command && (
        <button
          type="button"
          className={`flex size-5 shrink-0 items-center justify-center rounded-md border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-chatbox-border-brand ${
            session.autoStart
              ? 'text-chatbox-tint-brand hover:text-chatbox-tint-primary'
              : 'text-chatbox-tint-tertiary hover:text-chatbox-tint-secondary'
          }`}
          title={
            session.autoStart
              ? 'Launch on startup: on (click to turn off)' //
              : 'Launch on startup: off (click to turn on)'
          }
          aria-label={session.autoStart ? 'Turn off launch on startup' : 'Turn on launch on startup'}
          aria-pressed={Boolean(session.autoStart)}
          data-testid={`session-power-${session.id}`}
          onClick={(event) => {
            event.stopPropagation()
            onToggleAutoStart()
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <ScalableIcon icon={IconPower} size={12} strokeWidth={ICON_STROKE_WIDTH} />
        </button>
      )}
      <span className={`max-w-[120px] truncate ${session.autoStart ? 'text-chatbox-tint-brand' : ''}`}>
        {session.name}
      </span>
      <button
        type="button"
        className={`flex size-5 shrink-0 items-center justify-center rounded-md border-0 bg-transparent p-0 text-chatbox-tint-secondary outline-none hover:bg-chatbox-background-gray-secondary hover:text-chatbox-tint-primary focus-visible:ring-2 focus-visible:ring-chatbox-border-brand ${active ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}
        title={`Delete ${session.name}`}
        aria-label={`Delete ${session.name}`}
        onClick={(event) => {
          event.stopPropagation()
          onKill()
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <ScalableIcon icon={IconX} size={12} strokeWidth={ICON_STROKE_WIDTH} />
      </button>
    </div>
  )
}

/**
 * Right-click editor for a session: the command line typed into the shell whenever its process
 * starts. Launch-on-startup is toggled from the power button on the tab itself. The command
 * applies on the next process start; a live shell is not restarted by saving.
 */
function SessionConfigModal({
  session,
  onSave,
  onClose,
}: {
  session: TerminalSessionMeta
  onSave: (command: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [command, setCommand] = useState(session.command ?? '')

  return (
    <Modal opened onClose={onClose} title={t(`Configure ${session.name}`)} centered size="md">
      <Stack gap="sm">
        <TextInput
          label={t('Launch command')}
          description={t('Typed into this shell whenever its terminal starts.')}
          placeholder={t('e.g. H:\\strata\\lamina\\run-ai-mtp.bat')}
          value={command}
          onChange={(event) => setCommand(event.currentTarget.value)}
          data-testid="session-config-command"
        />
        <Group justify="flex-end" mt="xs">
          <Button variant="subtle" size="xs" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button size="xs" onClick={() => onSave(command)}>
            {t('Save')}
          </Button>
        </Group>
      </Stack>
    </Modal>
  )
}

/**
 * The lower section wrapper: the shared container both the session route and the new-chat route
 * render. Handles the drag separator, the persisted height/mode and the collapse/maximize/hide
 * state machine; the content lives in `TerminalSection`.
 */
export function TerminalLowerSection({ containerRef, fill }: { containerRef: RefObject<HTMLElement | null>; fill?: boolean }) {
  const { t } = useTranslation()
  const { mode, height, startResize, resetHeight } = useTerminalLayout(containerRef)

  if (mode === 'hidden') return null

  const lowerStyle: CSSProperties =
    mode === 'maximized' || fill
      ? { flexGrow: 1, flexBasis: 0, minHeight: 0 }
      : {
          height: mode === 'collapsed' ? TERMINAL_COLLAPSED_HEIGHT : height,
          flexShrink: 0,
          // the upper section must keep a usable minimum on short windows
          maxHeight: `calc(100% - ${TERMINAL_MIN_UPPER_HEIGHT}px)`,
        }

  return (
    <div
      key="terminal-lower"
      className="relative flex min-h-0 shrink-0 flex-col overflow-hidden bg-chatbox-background-primary"
      style={lowerStyle}
    >
      {mode === 'normal' && !fill && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('Resize terminal') ?? undefined}
          onPointerDown={startResize}
          onDoubleClick={resetHeight}
          className="h-1.5 w-full shrink-0 cursor-row-resize border-0 border-t border-solid border-chatbox-border-primary bg-chatbox-background-secondary hover:bg-chatbox-background-brand-secondary"
        />
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        <TerminalSection mode={mode} />
      </div>
    </div>
  )
}

export function TerminalView({ activeId }: { activeId: string }) {
  const { t } = useTranslation()
  const placeRef = useRef<HTMLDivElement>(null)
  const [live, setLive] = useState<boolean | null>(null)
  const [nonce, setNonce] = useState(0)
  const terminal = platform.terminal
  const meta = useTerminalStore((s) => s.sessions.find((session) => session.id === activeId))
  const commandEnabled = Boolean(meta?.command) && Boolean(meta?.autoStart)

  const launch = useCallback(async () => {
    if (!terminal || !activeId) return
    const current = useTerminalStore.getState().sessions.find((s) => s.id === activeId)
    const info = await terminal.create(activeId, current?.name ?? 'Shell', current?.cwd, current?.command)
    if (!info) {
      // The process may already be running (e.g. launch-on-startup raced this activation).
      const list = await terminal.list()
      setLive(list.some((t) => t.id === activeId))
      return
    }
    // Recreate the view with a fresh xterm so the new shell's banner renders cleanly.
    disposeTerminalRuntime(activeId)
    setNonce((value) => value + 1)
    setLive(true)
  }, [terminal, activeId])

  useEffect(() => {
    if (!activeId) return
    const place = placeRef.current
    if (!place) return
    let cancelled = false
    ensureTerminalDataSubscription()
    const rt = getOrCreateTerminalRuntime(activeId)
    syncTerminalContainer(rt, place)

    const fit = () => {
      if (!place.clientHeight) return
      try {
        rt.fitAddon.fit()
      } catch {
        // detached/resized mid-fit
      }
      const { cols, rows } = rt.term
      if (cols >= 1 && rows >= 1) {
        void platform.terminal?.resize(activeId, cols, rows)
      }
    }
    const raf = requestAnimationFrame(() => {
      if (!cancelled) fit()
    })
    const ro = new ResizeObserver(() => {
      if (!cancelled) fit()
    })
    ro.observe(place)

    if (terminal) {
      terminal
        .list()
        .then((list) => {
          if (!cancelled) setLive(list.some((t) => t.id === activeId))
        })
        .catch(() => {
          if (!cancelled) setLive(false)
        })
    }
    const unsubExit = terminal?.onExit(({ id: exitedId }) => {
      if (exitedId === activeId && !cancelled) setLive(false)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      unsubExit?.()
      detachTerminalContainer(rt)
    }
    // Only re-bind when the active session or a launch nonce changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, nonce])

  // Power-gated launch: while this tab is open and its power toggle is on, keep the process
  // running. Turning the toggle on starts an idle tab immediately; turning it off only stops
  // future auto-launches, a running process is left alone.
  useEffect(() => {
    if (!terminal || !commandEnabled) return
    let cancelled = false
    void (async () => {
      const list = await terminal.list().catch(() => [])
      if (cancelled) return
      if (list.some((t) => t.id === activeId)) {
        setLive(true)
        return
      }
      void launch()
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandEnabled, activeId])

  if (!terminal) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-4 text-center">
        <p className="text-sm text-chatbox-tint-secondary">{t('Terminal is not available on this platform')}</p>
      </div>
    )
  }

  const focusTerminal = () => {
    const rt = instances_lookup(activeId)
    if (!rt || rt.exited) return
    try {
      rt.term.focus()
    } catch {
      // already disposed
    }
  }

  return (
    <div className="relative h-full min-h-0 w-full bg-chatbox-background-primary" onPointerDown={focusTerminal} onClick={focusTerminal}>
      <div ref={placeRef} className="absolute inset-2 overflow-hidden" />
      {live === false && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-chatbox-background-secondary/80 px-4 text-center" onPointerDown={(event) => event.stopPropagation()}>
          <p className="text-sm text-chatbox-tint-secondary">{t('Shell is not running')}</p>
          <Button size="xs" variant="light" onClick={() => void launch()}>
            {t('Launch shell')}
          </Button>
        </div>
      )}
    </div>
  )
}

export function TerminalSection({ mode }: { mode: TerminalMode }) {
  const { t } = useTranslation()
  const sessions = useTerminalStore((s) => s.sessions)
  const activeId = useTerminalStore((s) => s.activeId)
  const setActive = useTerminalStore((s) => s.setActive)
  const setMode = useTerminalStore((s) => s.setMode)
  const updateSession = useTerminalStore((s) => s.updateSession)
  const { createSession, killSession, rename, activate } = useTerminalActions()
  const [configTarget, setConfigTarget] = useState<TerminalSessionMeta | null>(null)

  useEffect(() => {
    ensureTerminalDataSubscription()
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col bg-chatbox-background-primary">
      {/* Controls strip */}
      <div className="flex h-[38px] shrink-0 select-none items-center gap-1 border-0 border-b border-solid border-chatbox-border-primary bg-chatbox-background-secondary px-1.5">
        <div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:thin]">
          {sessions.map((session) => (
            <SessionChip
              key={session.id}
              session={session}
              active={session.id === activeId}
              onActivate={() => activate(session.id)}
              onRename={(name) => void rename(session.id, name)}
              onKill={() => void killSession(session.id)}
              onConfigure={() => setConfigTarget(session)}
              onToggleAutoStart={() => updateSession(session.id, { autoStart: !session.autoStart })}
            />
          ))}
        </div>
        <IconButton
          icon={IconPlus}
          iconSize={ICON_SIZE.inline}
          className="shrink-0"
          aria-label={t('New terminal') || undefined}
          title={t('New terminal') || undefined}
          onClick={() => void createSession()}
        />
        <span className="mx-0.5 h-4 w-px shrink-0 bg-chatbox-border-primary" aria-hidden />
        <div className="flex shrink-0 items-center gap-1">
          {mode === 'maximized' ? (
            <IconButton
              icon={IconMinimize}
              iconSize={ICON_SIZE.inline}
              aria-label={t('Restore terminal') || undefined}
              title={t('Restore terminal') || undefined}
              onClick={() => setMode('normal')}
            />
          ) : mode === 'collapsed' ? (
            <IconButton
              icon={IconChevronUp}
              iconSize={ICON_SIZE.inline}
              aria-label={t('Restore terminal') || undefined}
              title={t('Restore terminal') || undefined}
              onClick={() => setMode('normal')}
            />
          ) : (
            <>
              <IconButton
                icon={IconChevronDown}
                iconSize={ICON_SIZE.inline}
                aria-label={t('Collapse terminal') || undefined}
                title={t('Collapse terminal') || undefined}
                onClick={() => setMode('collapsed')}
              />
              <IconButton
                icon={IconMaximize}
                iconSize={ICON_SIZE.inline}
                aria-label={t('Maximize terminal') || undefined}
                title={t('Maximize terminal') || undefined}
                onClick={() => setMode('maximized')}
              />
            </>
          )}
          <IconButton
            icon={IconX}
            iconSize={ICON_SIZE.inline}
            aria-label={t('Hide terminal') || undefined}
            title={t('Hide terminal') || undefined}
            onClick={() => setMode('hidden')}
          />
        </div>
      </div>

      {/* View — kept mounted (hidden when collapsed) so xterm never rebinds */}
      {mode !== 'hidden' && (
        <div className={`relative min-h-0 flex-1 overflow-hidden ${mode === 'collapsed' ? 'h-0 [min-height:0] [flex-basis:0]' : ''}`}>
          {activeId ? (
            <TerminalView key={activeId} activeId={activeId} />
          ) : (
            <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-4 text-center">
              <p className="max-w-[240px] text-sm text-chatbox-tint-secondary">
                {t('No terminal yet. Open one to start a shell.')}
              </p>
              <Button size="xs" variant="light" onClick={() => void createSession()}>
                {t('Open terminal')}
              </Button>
            </div>
          )}
        </div>
      )}

      {configTarget && (
        <SessionConfigModal
          session={configTarget}
          onClose={() => setConfigTarget(null)}
          onSave={(command) => {
            updateSession(configTarget.id, { command: command.trim() || undefined })
            setConfigTarget(null)
          }}
        />
      )}
    </div>
  )
}

