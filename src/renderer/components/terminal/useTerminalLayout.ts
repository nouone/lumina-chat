import { useCallback, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import {
  clampTerminalHeight,
  DEFAULT_TERMINAL_HEIGHT,
  useTerminalStore,
} from '@/stores/terminalStore'

/**
 * Shared layout plumbing for the terminal lower section of the right-hand panel (used by both
 * the session route and the new-chat route). Owns the stored height, the drag separator and the
 * effective mode; the parent decides how the section looks for each mode.
 */
export const TERMINAL_MIN_UPPER_HEIGHT = 96
export const TERMINAL_COLLAPSED_HEIGHT = 38
export const TERMINAL_SEPARATOR_HEIGHT = 6

export function useTerminalLayout(containerRef: RefObject<HTMLElement | null>) {
  const mode = useTerminalStore((s) => s.mode)
  const heightPx = useTerminalStore((s) => s.heightPx)
  const setHeightPx = useTerminalStore((s) => s.setHeightPx)

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const container = containerRef.current
      if (!container) return
      event.preventDefault()
      const handle = event.currentTarget as HTMLDivElement
      handle.setPointerCapture?.(event.pointerId)

      const onMove = (move: globalThis.PointerEvent) => {
        const rect = container.getBoundingClientRect()
        const next = rect.bottom - move.clientY - TERMINAL_SEPARATOR_HEIGHT
        setHeightPx(clampTerminalHeight(next, rect.height, TERMINAL_MIN_UPPER_HEIGHT))
      }
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove)
        handle.removeEventListener('pointerup', onUp)
        handle.removeEventListener('pointercancel', onUp)
      }
      handle.addEventListener('pointermove', onMove)
      handle.addEventListener('pointerup', onUp)
      handle.addEventListener('pointercancel', onUp)
    },
    [containerRef, setHeightPx]
  )

  const resetHeight = useCallback(() => setHeightPx(null), [setHeightPx])

  const height = mode === 'maximized' ? undefined : heightPx ?? DEFAULT_TERMINAL_HEIGHT

  return { mode, height, startResize, resetHeight }
}
