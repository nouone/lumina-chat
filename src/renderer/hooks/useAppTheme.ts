import { createTheme, type ThemeOptions } from '@mui/material/styles'
import {
  DEFAULT_INTERFACE_COLORS,
  getDefaultInterfaceColors,
  LAMINA_PALETTE,
  matchesLaminaColors,
  resolveDefaultThemeColors,
  resolveInterfaceBrandColor,
} from '@shared/theme-colors'
import { useLayoutEffect, useMemo } from 'react'
import { settingsStore, useLanguage, useSettingsStore } from '@/stores/settingsStore'
import { uiStore, useUIStore } from '@/stores/uiStore'
import { type Language, Theme } from '../../shared/types'
import platform from '../platform'
import DesktopPlatform from '../platform/desktop_platform'

export const switchTheme = async (theme: Theme) => {
  let finalTheme = 'light' as 'light' | 'dark'
  if (theme === Theme.System) {
    finalTheme = (await platform.shouldUseDarkColors()) ? 'dark' : 'light'
  } else {
    finalTheme = theme === Theme.Dark ? 'dark' : 'light'
  }
  uiStore.setState({
    realTheme: finalTheme,
  })
  localStorage.setItem('initial-theme', finalTheme)
  if (platform instanceof DesktopPlatform) {
    await platform.switchTheme(finalTheme)
  }
}

export default function useAppTheme() {
  const theme = useSettingsStore((state) => state.theme)
  const interfaceColors = useSettingsStore((state) => state.interfaceColors ?? getDefaultInterfaceColors())
  const realTheme = useUIStore((state) => state.realTheme)
  const language = useLanguage()
  const colors = resolveDefaultThemeColors(interfaceColors[realTheme], realTheme)
  const defaults = DEFAULT_INTERFACE_COLORS[realTheme]
  const isDefault = (Object.keys(defaults) as Array<keyof typeof colors>).every(
    (key) => colors[key].toLowerCase() === defaults[key]
  )
  const isDefaultLight = isDefault && realTheme === 'light'

  useLayoutEffect(() => {
    switchTheme(theme)
  }, [theme])

  useLayoutEffect(() => {
    platform.onSystemThemeChange(() => {
      const theme = settingsStore.getState().theme
      switchTheme(theme)
    })
  }, [])

  useLayoutEffect(() => {
    // update material-ui theme
    document.querySelector('html')?.setAttribute('data-theme', realTheme)
    // update tailwindcss theme
    if (realTheme === 'dark') {
      document.documentElement.classList.add('dark')
    } else {
      document.documentElement.classList.remove('dark')
    }
  }, [realTheme])

  useLayoutEffect(() => {
    const brandColor = resolveInterfaceBrandColor(colors.brand, realTheme)
    const root = document.documentElement
    const rootStyle = root.style
    const palette = matchesLaminaColors(colors, realTheme) ? LAMINA_PALETTE[realTheme] : null
    root.toggleAttribute('data-default-light-palette', isDefaultLight)
    root.style.colorScheme = realTheme
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', palette?.background ?? colors.backgroundSecondary)
    const laminaColors = {
      '--chatbox-tint-primary': palette?.ink,
      '--chatbox-tint-secondary': palette?.softInk,
      '--chatbox-tint-tertiary': palette?.muted,
      '--chatbox-tint-brand': palette?.accentText,
      '--chatbox-border-primary': palette?.border,
      '--chatbox-border-secondary': palette?.border,
      '--chatbox-tint-error': palette?.danger,
      '--chatbox-tint-warning': palette?.warning,
      '--chatbox-background-brand-primary-hover': palette?.accentHover,
      '--chatbox-background-brand-secondary': palette?.accentTint,
      '--chatbox-bubble-user-fill':
        realTheme === 'dark'
          ? `color-mix(in srgb, var(--chatbox-background-primary) 75%, ${palette?.messageFill ?? '#426483'})`
          : isDefault
            ? '#e8f0f8'
            : palette?.messageFill,
      '--chatbox-bubble-user-ink': realTheme === 'dark' ? '#c5d0db' : isDefault ? '#243b53' : palette?.messageInk,
      '--chatbox-bubble-assistant-fill': isDefaultLight ? '#ffffff' : undefined,
      '--chatbox-bubble-assistant-border': isDefaultLight ? '#dee5ee' : undefined,
      '--chatbox-background-primary-hover': palette?.surface,
      '--chatbox-background-secondary-hover': palette?.raised,
    }
    for (const [property, value] of Object.entries(laminaColors)) {
      if (value) rootStyle.setProperty(property, value)
      else rootStyle.removeProperty(property)
    }
    rootStyle.setProperty('--chatbox-background-primary', palette?.background ?? colors.backgroundPrimary)
    rootStyle.setProperty('--chatbox-background-secondary', palette?.surface ?? colors.backgroundSecondary)
    rootStyle.setProperty('--chatbox-background-tertiary', colors.backgroundTertiary)
    rootStyle.setProperty('--chatbox-brand', brandColor)
  }, [colors, isDefault, isDefaultLight, realTheme])

  const themeObj = useMemo(
    () =>
      createTheme(
        getThemeDesign(
          realTheme,
          language,
          resolveInterfaceBrandColor(colors.brand, realTheme),
          colors.backgroundPrimary,
          matchesLaminaColors(colors, realTheme)
        )
      ),
    [colors, language, realTheme]
  )
  return themeObj
}

export function getThemeDesign(
  realTheme: 'light' | 'dark',
  language: Language,
  brandColor = getDefaultInterfaceColors()[realTheme].brand,
  backgroundColor = getDefaultInterfaceColors()[realTheme].backgroundPrimary,
  laminaColors = false
): ThemeOptions {
  return {
    palette: {
      mode: realTheme,
      primary: {
        main: brandColor,
      },
      // MUI internals can't handle CSS variables; concrete color values are needed
      background: {
        default: laminaColors ? LAMINA_PALETTE[realTheme].background : backgroundColor,
        paper: laminaColors ? LAMINA_PALETTE[realTheme].surface : backgroundColor,
      },
      ...(laminaColors
        ? { text: { primary: LAMINA_PALETTE[realTheme].ink, secondary: LAMINA_PALETTE[realTheme].muted } }
        : realTheme === 'light'
          ? {}
          : {
              // Same value as the dark --chatbox-tint-primary in globals.css.
              text: {
                primary: '#ececec',
              },
            }),
    },
    components: {
      // MUI lightens dark-mode Paper by elevation; Chatbox surfaces carry their own layering.
      MuiPaper: {
        styleOverrides: {
          root: {
            backgroundImage: 'none',
          },
        },
      },
      MuiSnackbarContent: {
        styleOverrides: {
          root: {
            backgroundColor: realTheme === 'dark' ? '#333333' : undefined,
            color: realTheme === 'dark' ? '#ffffff' : undefined,
          },
        },
      },
    },
    typography: {
      // In Chinese and Japanese the characters are usually larger,
      // so a smaller fontsize may be appropriate.
      ...(language === 'ar'
        ? {
            fontFamily: 'Cairo, Arial, sans-serif',
          }
        : {}),
      fontSize: 14,
    },
    direction: language === 'ar' ? 'rtl' : 'ltr',
    breakpoints: {
      values: {
        xs: 0,
        sm: 640, // Change the sm value to stay consistent with tailwindcss
        md: 900,
        lg: 1200,
        xl: 1536,
      },
    },
  }
}
