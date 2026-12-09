import { Button, Flex, Image } from '@mantine/core'
import { IconChevronRight } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { SettingRow, SettingSwitchRow, SettingsPage, SettingsSection } from '@/components/settings/SettingsLayout'
import useVersion from '@/hooks/useVersion'
import platform from '@/platform'
import { router } from '@/router'
import iconPNG from '@/static/icon.png'
import { useSettingsStore } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/about')({
  component: RouteComponent,
})

export function RouteComponent() {
  const { t } = useTranslation()
  const version = useVersion()
  const autoLaunch = useSettingsStore((s) => s.autoLaunch)
  const backgroundMode = useSettingsStore((s) => s.backgroundMode)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const hasVersion = /\d/.test(version.version)

  return (
    <SettingsPage title={t('About & Updates')} description={t('Version, updates and startup behavior.')}>
      <SettingsSection>
        <SettingRow
          id="version"
          label={
            <Flex align="center" gap="sm">
              <Image src={iconPNG} w={32} h={32} radius="md" />
              <span>Lumina Chat{hasVersion ? ` ${version.version}` : ''}</span>
            </Flex>
          }
          description="Upstream update checks are removed. Update Lumina Chat from its source or a Lumina Chat installer."
        />
        <SettingRow
          id="about-chatbox"
          label={t('About Lumina Chat')}
          control={
            <Button
              // The app router, not the settings one: settings can be open as an overlay whose
              // own router has no About page.
              onClick={() => void router.navigate({ to: '/about' })}
              variant="subtle"
              color="chatbox-gray"
              size="compact-sm"
              rightSection={<ScalableIcon icon={IconChevronRight} size={16} />}
            >
              {t('View')}
            </Button>
          }
        />
      </SettingsSection>
      {platform.type === 'desktop' && (
        <SettingsSection title={t('Startup & updates')}>
          <SettingSwitchRow
            id="auto-launch"
            label={t('Launch at system startup')}
            checked={autoLaunch}
            onChange={(checked) => setSettings({ autoLaunch: checked })}
          />
          <SettingSwitchRow
            id="background-mode"
            label="Keep running in the background"
            description="When on, closing the window hides it and Lumina Chat keeps running with a tray icon (Restore and Quit). When off, closing the window quits Lumina Chat and terminates its terminals, PTC workers and sandboxes."
            checked={backgroundMode}
            onChange={(checked) => setSettings({ backgroundMode: checked })}
          />
        </SettingsSection>
      )}
    </SettingsPage>
  )
}
