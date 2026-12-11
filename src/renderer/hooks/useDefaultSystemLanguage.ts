import { useEffect } from 'react'
import { settingsStore } from '@/stores/settingsStore'
import platform from '../platform'

export function useSystemLanguageWhenInit() {
  useEffect(() => {
    // Delay startup via a timer to avoid processing wrong initial data before the underlying storage loads asynchronously
    setTimeout(() => {
      ;(async () => {
        const { languageInited } = settingsStore.getState()
        if (!languageInited) {
          let locale = await platform.getLocale()

          // The web version temporarily doesn't auto-switch to Simplified Chinese, to avoid URL bans
          if (platform.type === 'web') {
            if (locale === 'zh-Hans') {
              locale = 'en'
            }
          }

          settingsStore.setState({
            language: locale,
            languageInited: true,
          })
        }
        settingsStore.setState({
          languageInited: true,
        })
      })()
    }, 2000)
  }, [])
}
