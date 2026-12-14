import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const root = resolve(__dirname, '../..')

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'uses Electron safeStorage in an isolated profile across two real process launches',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lumina-electron-credentials-'))
    const entry = join(directory, 'credential-probe.cjs')
    try {
      await build({
        stdin: {
          resolveDir: root,
          loader: 'ts',
          contents: `
            import { app, BrowserWindow } from 'electron'
            import { readFileSync, writeFileSync } from 'node:fs'
            import { join } from 'node:path'
            import { DesktopCredentialStore } from './src/main/desktop-credential-store'
            import { desktopCredentialEncryption } from './src/main/desktop-credential-encryption'
            import { LIST_PROVIDER_MODELS } from './src/shared/provider-discovery'
            import { registerProviderDiscoveryHandler } from './src/main/provider-discovery-ipc'
            import { DesktopSettingsAuthority } from './src/main/desktop-settings'
            import { readSanitizedConfig, retireHistoricalBackups } from './src/main/desktop-config-backups'
            const profile = process.env.LUMINA_CREDENTIAL_PROBE_PROFILE
            app.setPath('userData', profile)
            app.setPath('sessionData', profile)
            app.whenReady().then(async () => {
              const file = join(profile, 'probe-config.json')
              const historical = join(profile, 'config-backup-2026-12-12T00_00_00.000Z.json')
              const baseline = join(profile, 'config-backup-2026-12-14T00_00_00.000Z.json')
              const stage = process.env.LUMINA_CREDENTIAL_PROBE_STAGE
              if (stage === 'seed') {
                writeFileSync(file, JSON.stringify({ providers: { openai: {
                  apiKey: 'electron-probe-key', apiHost: 'https://probe.invalid', concurrencyLimit: 2,
                  oauth: { accessToken: 'electron-probe-oauth', refreshToken: 'electron-probe-refresh' },
                } } }))
                writeFileSync(historical, JSON.stringify({ configVersion: 9, settings: {
                  openaiKey: 'electron-historical-key', model: 'historical-model',
                } }))
              }
              const authority = new DesktopSettingsAuthority({
                read: () => JSON.parse(readFileSync(file, 'utf8')),
                write: (value) => writeFileSync(file, JSON.stringify(value)),
                isLegacyProfile: () => true,
              }, new DesktopCredentialStore(profile, desktopCredentialEncryption))
              const projection = authority.read()
              const operational = authority.readForOperation().settings.providers.openai
              const expectedKey = stage === 'seed' ? 'electron-probe-key' : 'electron-replacement-key'
              if (projection.status !== 'ready' || JSON.stringify(projection).includes(expectedKey) ||
                  operational.apiKey !== expectedKey || operational.apiHost !== 'https://probe.invalid' ||
                  operational.concurrencyLimit !== 2 || Boolean(operational.oauth) !== (stage === 'seed')) {
                throw new Error('OS credential readback failed: ' + projection.status + ' ' + projection.credentialProblem)
              }
              const owner = new BrowserWindow({
                show: false,
                webPreferences: { preload: join(profile, 'discovery-preload.cjs') },
              })
              registerProviderDiscoveryHandler(() => owner.webContents, authority, async () => ({
                platformType: 'desktop',
                request: {
                  async apiRequest({ url, headers }) {
                    if (url !== 'https://probe.invalid/v1/models' || headers.Authorization !== 'Bearer ' + expectedKey) {
                      throw new Error('Discovery did not use committed settings')
                    }
                    return Response.json({ data: [{ id: 'probe-model', apiKey: expectedKey }] })
                  },
                },
              }))
              await owner.loadURL('about:blank')
              const discovered = await owner.webContents.executeJavaScript(
                'window.discover(' + JSON.stringify(LIST_PROVIDER_MODELS) + ')'
              )
              owner.destroy()
              if (JSON.stringify(discovered) !== JSON.stringify({
                ok: true, models: [{ modelId: 'probe-model', type: 'chat' }],
              })) throw new Error('Desktop discovery did not return model metadata')
              if (stage === 'seed') {
                writeFileSync(baseline, JSON.stringify({ settings: JSON.parse(readFileSync(file, 'utf8')) }))
                const cleanup = retireHistoricalBackups(baseline, [historical])
                if (cleanup.pending) throw new Error('Historical backup cleanup failed')
                authority.commit({
                  operation: 'credential',
                  expected: { epoch: projection.epoch, revision: projection.revision },
                  providerId: 'openai',
                  change: { family: 'apiKey', value: 'electron-replacement-key' },
                })
                authority.signOutOAuth('openai')
              }
              const restored = readSanitizedConfig(historical)
              if (restored.settings.model !== 'historical-model') throw new Error('Recovery data changed')
              console.log('VERIFIED_OS_READBACK')
              app.quit()
            }).catch((error) => {
              console.error(error.message)
              app.exit(1)
            })
          `,
        },
        outfile: entry,
        tsconfig: join(root, 'tsconfig.json'),
        bundle: true,
        platform: 'node',
        external: ['electron'],
        logLevel: 'silent',
      })
      await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({ name: 'lumina-credential-probe', main: 'credential-probe.cjs' })
      )
      await writeFile(
        join(directory, 'discovery-preload.cjs'),
        `const { contextBridge, ipcRenderer } = require('electron')
         contextBridge.exposeInMainWorld('discover', (channel) => ipcRenderer.invoke(channel, 'openai'))`
      )
      const electron: unknown = require('electron')
      if (typeof electron !== 'string') throw new Error('Could not resolve the Electron executable.')
      for (const stage of ['seed', 'restart']) {
        const env = { ...process.env, LUMINA_CREDENTIAL_PROBE_STAGE: stage, LUMINA_CREDENTIAL_PROBE_PROFILE: directory }
        delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
        try {
          const result = await run(electron, ['--disable-gpu', '--user-data-dir=' + directory, directory], {
            env,
            timeout: 15_000,
            windowsHide: true,
          })
          expect(result.stdout).toContain('VERIFIED_OS_READBACK')
        } catch (error) {
          const failure = error as { code?: number; signal?: string; stdout?: string; stderr?: string }
          throw new Error(
            `Electron probe ${stage} exited with ${failure.code ?? failure.signal}: ${failure.stdout ?? ''}${failure.stderr ?? ''}`,
            { cause: error }
          )
        }
      }
      expect(await readFile(join(directory, 'probe-config.json'), 'utf8')).not.toContain('electron-probe-key')
      const encrypted = await readFile(join(directory, 'model-provider-credentials'))
      expect(encrypted.includes(Buffer.from('electron-replacement-key'))).toBe(false)
      expect(await readFile(join(directory, 'config-backup-2026-12-12T00_00_00.000Z.json'), 'utf8')).not.toContain(
        'electron-historical-key'
      )
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    }
  },
  40_000
)
