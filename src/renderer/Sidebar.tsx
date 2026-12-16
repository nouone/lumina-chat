import { registerPlugin } from '@capacitor/core'
import { Box, Button, Flex, Image, NavLink, Stack, Text } from '@mantine/core'
import SwipeableDrawer from '@mui/material/SwipeableDrawer'
import { TestId } from '@shared/automation/testids'
import { Theme } from '@shared/types'
import {
  IconCode,
  IconDownload,
  IconHelpCircle,
  IconInfoCircle,
  IconLayoutSidebarLeftCollapse,
  IconMessageChatbot,
  IconWorld,
  IconMoon,
  IconPhotoPlus,
  IconPlus,
  type IconProps,
  IconSearch,
  IconSettings,
  IconSun,
  IconTerminal,
} from '@tabler/icons-react'
import { useNavigate, useParams, useRouterState } from '@tanstack/react-router'
import clsx from 'clsx'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { type CSSProperties, type ElementType, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AppTooltip as Tooltip } from '@/components/ui/tooltip'
import { useBuiltInBrowserTabs } from './components/chat/BuiltInBrowserPanel'
import { ActionMenu } from './components/ActionMenu'
import Divider from './components/common/Divider'
import { ICON_SIZE, ICON_STROKE_WIDTH, IconButton, type IconButtonProps } from './components/common/IconButton'
import { ScalableIcon } from './components/common/ScalableIcon'
import ThemeSwitchButton from './components/dev/ThemeSwitchButton'
import { useAppTitleBarHeight } from './components/layout/AppTitleBar'
import { SidebarDesktopDownloadCard, useWebAppDownloadPromptVisible } from './components/layout/DesktopDownloadReminder'
import { SidebarLowQuotaReminder } from './components/layout/LowQuotaReminder'
import { overlayStackAtom } from './components/layout/Overlay'
import { formatShortcut } from './components/Shortcut'
import { getMonitorTabId } from './components/session/SessionSidePanel'
import { draftMonitorUrlAtom, openDraftMonitorAtom, openDraftTerminalAtom } from './components/session/NewChatMonitor'
import SessionList from './components/session/SessionList'
import { FORCE_ENABLE_DEV_PAGES } from './dev/devToolsConfig'
import { useIsSmallScreen, useSidebarWidth } from './hooks/useScreenChange'
import useVersion from './hooks/useVersion'
import { navigateToSettings } from './modals/settings-navigation'
import { trackingEvent } from './packages/event'
import { openLiteHelpChat } from './packages/lite-help'
import { buildChatboxUrl } from './packages/remote'
import platform from './platform'
import { getSidebarModalSx } from './sidebar-drawer'
import icon from './static/icon.png'
import { useSessionMonitorUrlState, useSessionProviderId } from './stores/session/session-settings'
import { useLanguage, useSettingsStore } from './stores/settingsStore'
import { useTerminalStore } from './stores/terminalStore'
import { add as addToast } from './stores/toastActions'
import { useUIStore } from './stores/uiStore'
import { installUpdate, useUpdateStore } from './stores/updateStore'
import { isMonitorAddress } from './utils/monitor-address'
import { resolveProviderSegmentUrl } from './utils/resolve-monitor-url'
import { CHATBOX_BUILD_PLATFORM, CHATBOX_BUILD_TARGET } from './variables'

interface ChatboxWebViewPlugin {
  setTextInteractionEnabled(options: { enabled: boolean }): Promise<void>
}

const ChatboxWebView = registerPlugin<ChatboxWebViewPlugin>('ChatboxWebView')

function setIosTextInteractionEnabled(enabled: boolean) {
  if (CHATBOX_BUILD_TARGET !== 'mobile_app' || CHATBOX_BUILD_PLATFORM !== 'ios') {
    return
  }

  void ChatboxWebView.setTextInteractionEnabled({ enabled }).catch((error: unknown) => {
    console.warn('Failed to update iOS text interaction:', error)
  })
}

import { useRunHistoryNavigation } from '@/components/session/RunHistory'
import { runHistoryEnabled } from '@/stores/run-history'

export default function Sidebar() {
  const openRunHistory = useRunHistoryNavigation()
  const { t } = useTranslation()
  const versionHook = useVersion()
  const language = useLanguage()
  const navigate = useNavigate()
  const showSidebar = useUIStore((s) => s.showSidebar)
  const hasOverlay = useAtomValue(overlayStackAtom).length > 0
  const setShowSidebar = useUIStore((s) => s.setShowSidebar)
  const setSidebarWidth = useUIStore((s) => s.setSidebarWidth)
  const setOpenSearchDialog = useUIStore((s) => s.setOpenSearchDialog)

  const sessionListViewportRef = useRef<HTMLDivElement>(null)
  const [isSessionListAtTop, setIsSessionListAtTop] = useState(true)
  const sidebarFontSize = useSettingsStore((s) => s.sidebarFontSize)

  const sidebarWidth = useSidebarWidth()

  const isSmallScreen = useIsSmallScreen()
  const showDownloadApp = CHATBOX_BUILD_PLATFORM === 'web'
  const webAppDownloadPromptVisible = useWebAppDownloadPromptVisible()
  const showDesktopDownloadCard = showDownloadApp && !isSmallScreen && webAppDownloadPromptVisible

  const [isResizing, setIsResizing] = useState(false)
  const resizeStartX = useRef<number>(0)
  const resizeStartWidth = useRef<number>(0)

  const titleBarHeight = useAppTitleBarHeight()
  const isSessionRoute = useRouterState({ select: (state) => state.location.pathname.startsWith('/session/') })
  const { sessionId } = useParams({ strict: false })
  const isNewChat = useRouterState({ select: (state) => state.location.pathname === '/' })
  const { url: sessionMonitorUrl, pending: sessionMonitorPending } = useSessionMonitorUrlState(sessionId ?? null)
  const draftMonitorUrl = useAtomValue(draftMonitorUrlAtom)
  const setOpenDraftMonitor = useSetAtom(openDraftMonitorAtom)
  const resolvedMonitorUrl = isNewChat ? draftMonitorUrl : isSessionRoute && sessionId ? sessionMonitorUrl : undefined
  // Named segments of this chat's provider page (e.g. health, logs); the New
  // Chat draft has no provider yet, so it keeps the plain button.
  const providerId = useSessionProviderId(isNewChat ? null : sessionId ?? null)
  const providerPage = useSettingsStore((s) => (providerId ? s.providers?.[providerId] : undefined))
  const pageSegments = providerPage?.pageSegments ?? []
  const [openingMonitor, setOpeningMonitor] = useState(false)
  const openSessionPanel = useUIStore((s) => s.openSessionPanel)

  const draftOpenUrl = useAtomValue(openDraftMonitorAtom)
  const panel = useUIStore((s) => (sessionId ? s.sessionPanels[sessionId] : undefined))
  const closeSessionPanel = useUIStore((s) => s.closeSessionPanel)
  const browser = useMemo(
    () => (sessionId && resolvedMonitorUrl && !isNewChat ? platform.builtInBrowser?.forSession(sessionId) : undefined),
    [sessionId, resolvedMonitorUrl, isNewChat]
  )
  const tabs = useBuiltInBrowserTabs(browser)
  // The Monitor button is active while the monitor shows in this chat: either
  // the panel sits on the monitor tab, or the chat has no explicit panel state
  // and follows the app-wide last monitor state (open), which shows the monitor.
  const lastMonitorOpen = useUIStore((s) => s.lastMonitorOpen)
  const setLastMonitorOpen = useUIStore((s) => s.setLastMonitorOpen)
  const monitorTabShowing = Boolean(
    panel?.open &&
      panel.tab === 'web' &&
      tabs?.tabs.some((tab) => tab.id === panel.webTab && isMonitorAddress(tab.url, resolvedMonitorUrl ?? ''))
  )
  const freshMonitorOpen = Boolean(
    resolvedMonitorUrl &&
      (isNewChat
        ? draftOpenUrl === resolvedMonitorUrl
        : isSessionRoute && sessionId && (monitorTabShowing || (!panel && lastMonitorOpen)))
  )
  // Switching chats lands before the new chat's header (and, for a panel
  // already sitting on the monitor, its tab list) resolve; rendering the
  // button from "unknown" mid-window unmounts or flips it — the flash. Hold
  // the last settled URL and state through that window, then take the fresh
  // values. The tab-list check only applies where the fresh state actually
  // reads tabs, so inherited chats settle as soon as their header does.
  const monitorTabsPending =
    Boolean(panel?.open && panel.tab === 'web') &&
    Boolean(browser) &&
    (tabs === undefined || (sessionId !== undefined && tabs.sessionId !== sessionId))
  const monitorSettled = !sessionMonitorPending && !monitorTabsPending
  const monitorStateRef = useRef<{ url: string | undefined; open: boolean }>({ url: undefined, open: false })
  if (monitorSettled) monitorStateRef.current = { url: resolvedMonitorUrl, open: freshMonitorOpen }
  const monitorUrl = monitorSettled ? resolvedMonitorUrl : monitorStateRef.current.url
  const monitorOpen = monitorSettled ? freshMonitorOpen : monitorStateRef.current.open
  const monitorLabel = monitorOpen ? t('Hide provider page') : t('Open provider page')

  /** Opens the given address in this chat's panel, reusing its existing tab. */
  async function openMonitorAt(rawUrl: string) {
    if (!monitorSettled) return
    // The New Chat draft has no session id or per-chat browser: the draft panel
    // follows the draft URL atom, so opening there just sets that state.
    if (isNewChat) {
      const target = rawUrl.trim() || resolvedMonitorUrl
      if (!target) return
      setOpenDraftMonitor(target)
      setLastMonitorOpen(true)
      return
    }
    if (!sessionId || !browser) return
    setOpeningMonitor(true)
    try {
      const url = new URL(rawUrl)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error(t('Enter an HTTP or HTTPS provider page URL.')!)
      const { tabs } = await browser.getTabs()
      // Reuse the chat's provider-page tab (the one the panel remembers, tolerant
      // of a redirected or hash-routed address) or any empty tab, instead of
      // opening a new one on every click. Only a chat with no usable tab gets a
      // fresh one; a tab on another provider's page is navigated to this one.
      const remembered = getMonitorTabId(sessionId)
      const existing =
        tabs.find((tab) => tab.id === remembered) ??
        tabs.find((tab) => isMonitorAddress(tab.url, url.href)) ??
        tabs.find((tab) => !tab.url)
      const tabId = existing?.id ?? (await browser.openTab())
      openSessionPanel(sessionId, 'web', tabId)
      if (!existing || !existing.url || !isMonitorAddress(existing.url, url.href)) {
        await browser.tab(tabId).navigate(url.href)
      }
    } catch (error) {
      addToast(error instanceof Error ? error.message : String(error))
    } finally {
      setOpeningMonitor(false)
    }
  }

  async function openMonitor() {
    if (!monitorSettled || !resolvedMonitorUrl || openingMonitor) return
    if (isNewChat) {
      // The draft panel has no per-chat entry; the app-wide flag carries its
      // state into the created conversation.
      const nextOpen = !monitorOpen
      setOpenDraftMonitor(nextOpen ? resolvedMonitorUrl : undefined)
      setLastMonitorOpen(nextOpen)
      return
    }
    if (!sessionId) return
    if (monitorOpen) {
      // Same close the panel's X performs: this chat only, and the app-wide
      // last monitor state follows it.
      closeSessionPanel(sessionId)
      return
    }
    await openMonitorAt(resolvedMonitorUrl)
  }

  // Terminal visibility reuses the global terminalStore mode; the lower section only mounts
  // inside the conversation panel or the new-chat panel, so showing it also opens that panel.
  const [openDraftTerminal, setOpenDraftTerminal] = useAtom(openDraftTerminalAtom)
  const terminalMode = useTerminalStore((s) => s.mode)
  const setTerminalMode = useTerminalStore((s) => s.setMode)
  const isNewChatTerminal = isNewChat && !sessionId
  const terminalVisible = isNewChatTerminal
    ? Boolean(openDraftTerminal && terminalMode !== 'hidden')
    : Boolean(sessionId && panel?.open) && terminalMode !== 'hidden'
  const terminalLabel = terminalVisible ? t('Hide terminal') : t('Show terminal')

  function toggleTerminal() {
    if (isNewChatTerminal) {
      if (terminalVisible) {
        setOpenDraftTerminal(false)
        setTerminalMode('hidden')
        return
      }
      setTerminalMode('normal')
      setOpenDraftTerminal(true)
      return
    }
    if (!sessionId) return
    if (terminalVisible) {
      setTerminalMode('hidden')
      return
    }
    setTerminalMode('normal')
    openSessionPanel(sessionId)
  }

  const footerButtonSize = isSmallScreen ? 'lg' : 'md'
  const footerIconSize = isSmallScreen ? ICON_SIZE.touch : ICON_SIZE.nav

  const closeOnSmallScreen = useCallback(() => {
    if (isSmallScreen) {
      setShowSidebar(false)
    }
  }, [isSmallScreen, setShowSidebar])

  const handleOpenSearch = useCallback(() => {
    setOpenSearchDialog(true, !isSessionRoute)
    closeOnSmallScreen()
  }, [closeOnSmallScreen, isSessionRoute, setOpenSearchDialog])

  const handleCreateNewSession = useCallback(() => {
    navigate({ to: `/` })

    if (isSmallScreen) {
      setShowSidebar(false)
    }
    trackingEvent('create_new_conversation', { event_category: 'user' })
  }, [navigate, setShowSidebar, isSmallScreen])

  const handleCreateNewPictureSession = useCallback(() => {
    navigate({ to: '/image-creator' })
    if (isSmallScreen) {
      setShowSidebar(false)
    }
    trackingEvent('open_image_creator', { event_category: 'user' })
  }, [isSmallScreen, setShowSidebar, navigate])

  const handleDownloadApp = useCallback(() => {
    void platform.openLink(
      buildChatboxUrl(`/redirect_app/homepage/${language}?utm_source=web&utm_content=sidebar_download_app#download`)
    )
    if (isSmallScreen) {
      setShowSidebar(false)
    }
    trackingEvent('download_app', { event_category: 'user' })
  }, [isSmallScreen, language, setShowSidebar])

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      if (isSmallScreen) return
      e.preventDefault()
      e.stopPropagation()
      setIsResizing(true)
      resizeStartX.current = e.clientX
      resizeStartWidth.current = sidebarWidth
    },
    [isSmallScreen, sidebarWidth]
  )

  useEffect(() => {
    if (!isResizing) return

    const handleMouseMove = (e: MouseEvent) => {
      const isRTL = language === 'ar'
      const deltaX = isRTL ? resizeStartX.current - e.clientX : e.clientX - resizeStartX.current
      const newWidth = Math.max(200, Math.min(500, resizeStartWidth.current + deltaX))
      setSidebarWidth(newWidth)
    }

    const handleMouseUp = () => {
      setIsResizing(false)
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [isResizing, language, setSidebarWidth])

  useEffect(() => {
    setIosTextInteractionEnabled(!(isSmallScreen && showSidebar && !hasOverlay))

    return () => {
      setIosTextInteractionEnabled(true)
    }
  }, [isSmallScreen, showSidebar, hasOverlay])

  return (
    <SwipeableDrawer
      anchor={language === 'ar' ? 'right' : 'left'}
      variant={isSmallScreen ? 'temporary' : 'persistent'}
      open={showSidebar}
      onClose={() => setShowSidebar(false)}
      onOpen={() => setShowSidebar(true)}
      ModalProps={{
        keepMounted: true, // Better open performance on mobile.
        disableEnforceFocus: true, // Close the focus trap so inputs in modals opened while the sidebar is open remain clickable
        sx: getSidebarModalSx(showSidebar),
      }}
      sx={{
        '& .MuiDrawer-paper': {
          backgroundColor: 'var(--chatbox-background-secondary)',
          backgroundImage: 'none',
          ...(!isSmallScreen ? { boxShadow: 'none' } : {}),
          border: 0,
          boxSizing: 'border-box',
          width: isSmallScreen ? '75vw' : sidebarWidth,
          maxWidth: '75vw',
          ...(titleBarHeight
            ? {
                top: `calc(var(--mobile-safe-area-inset-top, 0px) + ${titleBarHeight}px)`,
                height: 'auto',
                bottom: 0,
              }
            : {}),
        },
      }}
      SlideProps={language === 'ar' ? { direction: 'left' } : undefined}
      PaperProps={{
        sx: {
          overflowY: 'initial',
          ...(language === 'ar' ? { direction: 'rtl' } : {}),
          // ModalProps.sx replaces the root sx on the temporary drawer, so its width is set on the paper.
          ...(isSmallScreen ? { width: '75vw' } : {}),
        },
      }}
      disableSwipeToOpen={CHATBOX_BUILD_PLATFORM !== 'ios'} // Enable SwipeToOpen only on iOS devices
    >
      <Stack
        data-testid={TestId.sidebar.root}
        bg="var(--chatbox-background-secondary)"
        style={{ '--sidebar-font-size': `${sidebarFontSize}px` } as CSSProperties}
        h="100%"
        gap={0}
        pt={titleBarHeight ? 0 : 'var(--mobile-safe-area-inset-top, 0px)'}
        pb="var(--mobile-safe-area-inset-bottom, 0px)"
        className="relative local-sidebar-font"
      >
        {/* Wide layouts show the app name and the collapse button in the app title bar. */}
        {isSmallScreen && (
          <Flex align="center" justify="space-between" gap="xs" px="md" py="sm" className="border-0">
            <Flex
              align="center"
              gap="xs"
              miw={0}
              flex={1}
              onClick={() => navigate({ to: '/about' })}
              className="cursor-pointer"
            >
              <Image src={icon} w={20} h={20} />
              <Text span c="chatbox-primary" fz={16} lh="24px" fw={600} truncate>
                Lumina Chat
              </Text>
              {/\d/.test(versionHook.version) && (
                <Text span c="chatbox-tertiary" size="sm">
                  {versionHook.version}
                </Text>
              )}
              {FORCE_ENABLE_DEV_PAGES && <ThemeSwitchButton size="xs" />}
            </Flex>
          </Flex>
        )}
        {!isSmallScreen && <Box h="xs" />}

        <Stack gap={2} px="xs" pb="xs" className="relative shrink-0">
          {!isSmallScreen && <NewChatButton onClick={handleCreateNewSession} />}
          <SidebarNavRow
            testId={TestId.sidebar.search}
            label={t('Search')}
            icon={IconSearch}
            shortcut={isSmallScreen ? undefined : ['mod', 'K']}
            onClick={handleOpenSearch}
          />
          {runHistoryEnabled && (
            <SidebarNavRow
              label={t('Run history')}
              icon={IconMessageChatbot}
              onClick={() => openRunHistory('list')}
            />
          )}
          <SidebarNavRow
            testId={TestId.sidebar.newImage}
            label={t('Create Image')}
            icon={IconPhotoPlus}
            onClick={handleCreateNewPictureSession}
          />
          <SidebarNavRow
            label={t('My Copilots')}
            icon={IconMessageChatbot}
            onClick={() => {
              navigate({ to: '/copilots' })
              closeOnSmallScreen()
            }}
          />
          <Box
            data-testid={TestId.sidebar.scrollDivider}
            aria-hidden="true"
            pos="absolute"
            bottom={0}
            left="var(--mantine-spacing-xs)"
            right="var(--mantine-spacing-xs)"
            className="pointer-events-none"
            style={{ opacity: isSessionListAtTop ? 0 : 1 }}
          >
            <Divider />
          </Box>
        </Stack>

        <SessionList sessionListViewportRef={sessionListViewportRef} atTopStateChange={setIsSessionListAtTop} />

        <SidebarUpdateBanner />

        <Box px="xs" pb="xs" className="empty:hidden">
          <SidebarLowQuotaReminder />
        </Box>

        {showDesktopDownloadCard && (
          <Box px="xs" pb="xs">
            <SidebarDesktopDownloadCard />
          </Box>
        )}

        <Stack gap="xs" px="xs" pb="xs">
          <Divider />
          {showDownloadApp && !showDesktopDownloadCard && (
            <SidebarNavRow
              testId={TestId.sidebar.downloadApp}
              label={t('Download app')}
              icon={IconDownload}
              onClick={handleDownloadApp}
            />
          )}
          {isSmallScreen && <NewChatButton onClick={handleCreateNewSession} />}
          <Flex align="center" gap={2}>
            <Box flex={1} miw={0}>
              <SidebarNavRow
                testId={TestId.sidebar.settingsTrigger}
                label={t('Settings')}
                icon={IconSettings}
                onClick={() => {
                  navigateToSettings()
                  closeOnSmallScreen()
                }}
              />
            </Box>
            {monitorUrl && !isSmallScreen && platform.builtInBrowser && (
              pageSegments.length ? (
                // Configured segments: the button opens their menu, and each
                // item opens the provider page at that segment's URL. The app's
                // ActionMenu is the established footer-button menu pattern.
                <ActionMenu
                  position="top-end"
                  title={t('Provider page') as string}
                  items={[
                    ...pageSegments.map((segment) => ({
                      text: segment.label || segment.path,
                      icon: IconWorld,
                      onClick: () =>
                        void openMonitorAt(
                          resolveProviderSegmentUrl(providerPage, segment) ?? resolvedMonitorUrl!
                        ),
                    })),
                    { divider: true as const },
                    {
                      text: t('Provider page home') as string,
                      onClick: () => void openMonitorAt(resolvedMonitorUrl!),
                    },
                  ]}
                >
                  <IconButton
                    icon={IconWorld}
                    size={footerButtonSize}
                    iconSize={footerIconSize}
                    aria-label={monitorLabel}
                    aria-pressed={monitorOpen}
                    color={monitorOpen ? 'chatbox-brand' : 'chatbox-tertiary'}
                    bg={monitorOpen ? 'var(--chatbox-background-brand-secondary)' : undefined}
                    disabled={openingMonitor}
                  />
                </ActionMenu>
              ) : (
                <Tooltip label={monitorLabel} openDelay={500} withArrow>
                  <IconButton
                    icon={IconWorld}
                    size={footerButtonSize}
                    iconSize={footerIconSize}
                    aria-label={monitorLabel}
                    aria-pressed={monitorOpen}
                    color={monitorOpen ? 'chatbox-brand' : 'chatbox-tertiary'}
                    bg={monitorOpen ? 'var(--chatbox-background-brand-secondary)' : undefined}
                    disabled={openingMonitor}
                    onClick={openMonitor}
                  />
                </Tooltip>
              )
            )}
            {!isSmallScreen && (isNewChat || (isSessionRoute && sessionId)) && (
              <Tooltip label={terminalLabel} openDelay={500} withArrow>
                <IconButton
                  icon={IconTerminal}
                  size={footerButtonSize}
                  iconSize={footerIconSize}
                  aria-label={terminalLabel}
                  aria-pressed={terminalVisible}
                  color={terminalVisible ? 'chatbox-brand' : 'chatbox-tertiary'}
                  bg={terminalVisible ? 'var(--chatbox-background-brand-secondary)' : undefined}
                  onClick={toggleTerminal}
                />
              </Tooltip>
            )}
            {!versionHook.isExceeded && (
              <Tooltip label={t('Help')} openDelay={500} withArrow>
                <IconButton
                  icon={IconHelpCircle}
                  size={footerButtonSize}
                  iconSize={footerIconSize}
                  aria-label={t('Help')}
                  color="chatbox-tertiary"
                  onClick={() => {
                    void openLiteHelpChat().catch((error) => console.error('Could not open Help chat', error))
                    closeOnSmallScreen()
                  }}
                />
              </Tooltip>
            )}
            <ThemeToggleButton size={footerButtonSize} iconSize={footerIconSize} />
            {FORCE_ENABLE_DEV_PAGES && CHATBOX_BUILD_PLATFORM !== 'web' && (
              <Tooltip label="Dev Tools" openDelay={500} withArrow>
                <IconButton
                  icon={IconCode}
                  size={footerButtonSize}
                  iconSize={footerIconSize}
                  aria-label="Dev Tools"
                  color="chatbox-tertiary"
                  onClick={() => navigate({ to: '/dev' })}
                />
              </Tooltip>
            )}
            <AboutButton
              versionHook={versionHook}
              size={footerButtonSize}
              iconSize={footerIconSize}
              onClick={() => {
                navigate({ to: '/about' })
                closeOnSmallScreen()
              }}
            />
          </Flex>
        </Stack>
        {!isSmallScreen && (
          <Box
            onMouseDown={handleResizeStart}
            className={clsx(
              `sidebar-resizer absolute top-0 bottom-0 w-1 cursor-col-resize z-[1] bg-chatbox-border-primary opacity-0 hover:opacity-70 transition-opacity duration-200`,
              language === 'ar' ? '-left-1' : '-right-1'
            )}
          />
        )}
      </Stack>
    </SwipeableDrawer>
  )
}

/**
 * Desktop: shows update banner when an update is downloaded and ready to install.
 * Not shown on mobile (mobile uses dot indicator on About link).
 */
function SidebarUpdateBanner() {
  const isMobile = CHATBOX_BUILD_TARGET === 'mobile_app'
  if (isMobile) return null
  return <SidebarUpdateBannerInner />
}

function SidebarUpdateBannerInner() {
  const { t } = useTranslation()
  const updateStatus = useUpdateStore((s) => s.status)
  const updateVersion = useUpdateStore((s) => s.version)

  if (updateStatus !== 'downloaded') return null

  return (
    <Box px="xs" pb={4}>
      <Flex
        align="center"
        gap="xs"
        px="sm"
        py={6}
        className="rounded-md cursor-pointer bg-chatbox-background-gray-secondary hover:bg-chatbox-background-gray-secondary-hover"
        onClick={installUpdate}
      >
        <ScalableIcon icon={IconDownload} size={ICON_SIZE.inline} className="text-chatbox-tint-brand flex-shrink-0" />
        <Text size="sm" c="chatbox-primary" lineClamp={1} flex={1}>
          {`${t('Update ready to install')}${updateVersion ? ` (v${updateVersion})` : ''}`}
        </Text>
      </Flex>
    </Box>
  )
}

function NewChatButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  return (
    <Button
      variant="light"
      fullWidth
      h={isSmallScreen ? 44 : 36}
      mb={isSmallScreen ? 0 : 4}
      justify="flex-start"
      data-testid={TestId.sidebar.newChat}
      leftSection={<ScalableIcon icon={IconPlus} size={ICON_SIZE.inline} strokeWidth={ICON_STROKE_WIDTH} />}
      rightSection={
        isSmallScreen ? undefined : (
          <span className="text-xs font-normal opacity-70">{formatShortcut(['mod', 'N'])}</span>
        )
      }
      classNames={{ inner: 'w-full', label: 'flex-1' }}
      onClick={onClick}
    >
      {t('New Chat')}
    </Button>
  )
}

function SidebarNavRow(props: {
  label: string
  icon: ElementType<IconProps>
  onClick: () => void
  testId?: string
  shortcut?: string[]
}) {
  const isSmallScreen = useIsSmallScreen()
  return (
    <NavLink
      data-testid={props.testId}
      c="chatbox-secondary"
      className="rounded-md"
      h={isSmallScreen ? 44 : 36}
      px="xs"
      py={0}
      label={props.label}
      leftSection={<ScalableIcon icon={props.icon} size={ICON_SIZE.inline} strokeWidth={ICON_STROKE_WIDTH} />}
      rightSection={
        props.shortcut ? (
          <Text span size="xs" c="chatbox-tertiary">
            {formatShortcut(props.shortcut)}
          </Text>
        ) : undefined
      }
      onClick={props.onClick}
      variant="subtle"
    />
  )
}

/**
 * About button with update dot indicator.
 * Desktop: shows dot when electron-updater detects update (downloaded/available).
 * Mobile: shows dot when remote API says needCheckUpdate.
 */
function useShowUpdateDot(versionHook: ReturnType<typeof useVersion>) {
  const updateStatus = useUpdateStore((s) => s.status)
  const isMobile = CHATBOX_BUILD_TARGET === 'mobile_app'
  return isMobile ? versionHook.needCheckUpdate : updateStatus === 'downloaded'
}

function AboutButton({
  versionHook,
  size,
  iconSize,
  onClick,
}: {
  versionHook: ReturnType<typeof useVersion>
  size: IconButtonProps['size']
  iconSize: number
  onClick: () => void
}) {
  const { t } = useTranslation()
  const showDot = useShowUpdateDot(versionHook)
  const label = `${t('About')}${/\d/.test(versionHook.version) ? ` (${versionHook.version})` : ''}`

  return (
    <Tooltip label={label} openDelay={500} withArrow>
      <Box className="relative">
        <IconButton
          icon={IconInfoCircle}
          size={size}
          iconSize={iconSize}
          aria-label={label}
          data-testid={TestId.sidebar.about}
          color="chatbox-tertiary"
          onClick={onClick}
        />
        {showDot && (
          <Box w={8} h={8} bg="chatbox-brand" className="absolute top-1 right-1 pointer-events-none rounded-full" />
        )}
      </Box>
    </Tooltip>
  )
}

/** Dark / light mode toggle in the sidebar footer. Two-state (System behaves
 * as Light for the cycle, same as the dev ThemeSwitchButton); the full
 * picker stays in Settings → Appearance. */
function ThemeToggleButton({ size, iconSize }: { size: IconButtonProps['size']; iconSize: number }) {
  const { t } = useTranslation()
  const theme = useSettingsStore((s) => s.theme)
  const setTheme = useSettingsStore((s) => s.setSettings)
  const isDark = theme === Theme.Dark
  const label = isDark ? t('Dark mode (click for Light)') : t('Light mode (click for Dark)')

  return (
    <Tooltip label={label} openDelay={500} withArrow>
      <IconButton
        icon={isDark ? IconMoon : IconSun}
        size={size}
        iconSize={iconSize}
        aria-label={isDark ? t('Switch to light mode') : t('Switch to dark mode')}
        data-testid={TestId.sidebar.themeToggle}
        color="chatbox-tertiary"
        onClick={() => setTheme({ theme: isDark ? Theme.Light : Theme.Dark })}
      />
    </Tooltip>
  )
}
