import { useEffect } from 'react'
import { navigateToSettings } from '@/modals/settings-navigation'
import { router } from '@/router'
import { uiStore } from '@/stores/uiStore'
import { getOS } from '../packages/navigator'
import platform from '../platform'
import { switchToIndex, switchToNext } from '../stores/session/crud'
import { startNewThread } from '../stores/session/threads'
import { settingsStore } from '../stores/settingsStore'
import * as dom from './dom'
import { useIsSmallScreen } from './useScreenChange'

function isShortcutPressed(e: KeyboardEvent, shortcut: string) {
  if (!shortcut) {
    return false
  }

  const keys = shortcut.toLowerCase().split('+')
  const key = keys[keys.length - 1]
  const isMac = getOS() === 'Mac'
  const expectsMod = keys.includes('mod')
  const expectsCtrl = keys.includes('ctrl') || keys.includes('control') || (expectsMod && !isMac)
  const expectsMeta = keys.includes('meta') || keys.includes('command') || (expectsMod && isMac)
  const expectsAlt = keys.includes('alt') || keys.includes('option')
  const expectsShift = keys.includes('shift')

  return (
    e.key.toLowerCase() === key &&
    e.ctrlKey === expectsCtrl &&
    e.metaKey === expectsMeta &&
    e.altKey === expectsAlt &&
    e.shiftKey === expectsShift
  )
}

function getRouteSessionId() {
  const sessionRouteMatch = router.state.location.pathname.match(/^\/session\/([^/]+)/)
  return sessionRouteMatch?.[1] ? decodeURIComponent(sessionRouteMatch[1]) : null
}

function isVisible(element: HTMLElement) {
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.hidden || current.getAttribute('aria-hidden') === 'true') {
      return false
    }
    const style = window.getComputedStyle(current)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false
    }
  }
  return true
}

function hasVisibleDialog() {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some(isVisible)
}

function isEditableElement(element: Element) {
  return (
    element instanceof HTMLElement &&
    (element.tagName === 'INPUT' ||
      element.tagName === 'TEXTAREA' ||
      element.tagName === 'SELECT' ||
      element.isContentEditable)
  )
}

function shouldAutoFocusMessageInput() {
  if (hasVisibleDialog()) {
    return false
  }
  const active = document.activeElement
  return !active || active.id === dom.messageInputID || !isEditableElement(active)
}

export default function useShortcut() {
  const isSmallScreen = useIsSmallScreen()

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      keyboardShortcut(e)
    }
    const focusMessageInput = () => {
      // On large screens, auto-focus the input box when the window shows
      if (!isSmallScreen && shouldAutoFocusMessageInput()) {
        dom.focusMessageInput()
      }
    }
    const cancelOnFocus = platform.type === 'desktop' ? platform.onWindowFocused(focusMessageInput) : () => {}
    const cancelOnShow = platform.onWindowShow(focusMessageInput)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      cancelOnFocus()
      cancelOnShow()
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isSmallScreen])

  function keyboardShortcut(e: KeyboardEvent) {
    // e.key isn't used here because alt, option and shift all change e.key's value
    const shift = e.shiftKey
    const shortcuts = settingsStore.getState().shortcuts

    const ctrlKey = getOS() === 'Mac' ? e.metaKey : e.ctrlKey

    if (e.key === 'i' && ctrlKey) {
      dom.focusMessageInput()
      return
    }
    if (e.key === 'e' && ctrlKey) {
      dom.focusMessageInput()
      // Web search is global (automatic for every chat): the shortcut flips the global switch.
      const { extension, setSettings } = settingsStore.getState()
      const enabled = extension.webSearch.enabled === false
      setSettings({ extension: { ...extension, webSearch: { ...extension.webSearch, enabled } } })
      return
    }

    // Create new conversation CmdOrCtrl + N
    if (e.key === 'n' && ctrlKey && !shift) {
      router.navigate({
        to: '/',
      })
      return
    }
    // Create new topic CmdOrCtrl + Shift + N
    if (isShortcutPressed(e, shortcuts.messageListRefreshContext)) {
      e.preventDefault()
      const sid = getRouteSessionId()
      if (sid) {
        void startNewThread(sid)
      }
      return
    }
    // Create new image conversation
    if (isShortcutPressed(e, shortcuts.newPictureChat)) {
      e.preventDefault()
      router.navigate({
        to: '/image-creator',
      })
      return
    }
    if (e.code === 'Tab' && ctrlKey && !shift) {
      switchToNext()
    }
    if (e.code === 'Tab' && ctrlKey && shift) {
      switchToNext(true)
    }
    for (let i = 1; i <= 9; i++) {
      if (e.code === `Digit${i}` && ctrlKey) {
        switchToIndex(i - 1)
      }
    }

    if (e.key === 'k' && ctrlKey) {
      const openSearchDialog = uiStore.getState().openSearchDialog
      if (openSearchDialog) {
        uiStore.setState({ openSearchDialog: false })
      } else {
        uiStore.setState({ openSearchDialog: true })
      }
    }
    if (e.key === ',' && ctrlKey) {
      e.preventDefault()
      navigateToSettings()
      return
    }
  }
}
