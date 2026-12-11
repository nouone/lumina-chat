import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StorybookConfig } from '@storybook/react-vite'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const config: StorybookConfig = {
  stories: ['../src/renderer/**/*.stories.@(js|jsx|mjs|ts|tsx)'],
  addons: ['@storybook/addon-a11y', '@storybook/addon-docs'],
  framework: '@storybook/react-vite',
  viteFinal: async (config, { configType }) => {
    const nodeEnv = configType === 'PRODUCTION' ? 'production' : 'development'
    config.envDir = __dirname
    // Give Storybook its own Vite dependency cache directory. Otherwise it shares
    // the default node_modules/.vite with the electron-vite renderer dev server, and the two servers interrupt
    // each other's dependency pre-bundling: opening the UI inventory preview triggers Storybook to
    // re-optimize and rewrite the directory, so the renderer server reloads the page, making the dev app look like it 'restarted on its own'.
    config.cacheDir = resolve(__dirname, '../node_modules/.cache/storybook-vite')
    config.resolve = config.resolve || {}
    config.resolve.alias = {
      ...config.resolve.alias,
      '@': resolve(__dirname, '../src/renderer'),
      '@shared': resolve(__dirname, '../src/shared'),
    }
    // Force React and TanStack Router to a single instance, avoiding dependencies being bundled into multiple copies so that
    // RouterProvider's context and the one read by <Link>/useLinkProps are not the same (context is null).
    config.resolve.dedupe = [
      ...(config.resolve.dedupe ?? []),
      'react',
      'react-dom',
      '@tanstack/react-router',
    ]
    config.define = {
      ...config.define,
      'process.type': '"renderer"',
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
      'process.env.CHATBOX_BUILD_TARGET': JSON.stringify('unknown'),
      'process.env.CHATBOX_BUILD_PLATFORM': JSON.stringify('web'),
      'process.env.USE_LOCAL_API': JSON.stringify(''),
      'process.env.USE_BETA_API': JSON.stringify(''),
    }
    config.css = {
      ...config.css,
      postcss: resolve(__dirname, '../postcss.config.js'),
    }
    // Pre-include heavy shared dependencies so Storybook optimizes them once at startup, avoiding the race where opening a story
    // triggers first-time optimization of @tanstack/react-router and a full page reload (router context is
    // null for a moment, so rendering <Link> throws "Cannot read properties of null (reading 'isServer')").
    config.optimizeDeps = {
      ...config.optimizeDeps,
      include: [
        ...(config.optimizeDeps?.include || []),
        '@mantine/core',
        '@mantine/hooks',
        '@tanstack/react-router',
      ],
    }
    config.server = {
      ...config.server,
      watch: {
        ...config.server?.watch,
        ignored: [
          '**/.env',
          '**/.env.*',
          ...(Array.isArray(config.server?.watch?.ignored) ? config.server.watch.ignored : []),
        ],
      },
    }
    return config
  },
}
export default config
