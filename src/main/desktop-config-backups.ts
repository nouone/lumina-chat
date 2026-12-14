import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { encodePersistedSettings } from '@chatbox/core/domain/settings'
import { replaceFile, stripModelCredentials } from './desktop-credential-store'
import { decodeDesktopSettings } from './desktop-settings'

export function parseConfig(text: string): Record<string, unknown> {
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid configuration.')
  return value
}

export function sanitizeConfig(config: Record<string, unknown>) {
  const cleaned = Object.fromEntries(Object.entries(config).filter(([key]) => !key.startsWith('settings.')))
  if (Object.hasOwn(config, 'settings')) {
    const raw = config.settings as Record<string, unknown>
    cleaned.settings = {
      ...encodePersistedSettings(stripModelCredentials(decodeDesktopSettings(raw, true))),
      ...(Number.isSafeInteger(raw.__revision) ? { __revision: raw.__revision } : {}),
      ...(raw.__encryptedSettings === true ? { __encryptedSettings: true } : {}),
    }
  }
  return cleaned
}

export function readSanitizedConfig(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Invalid configuration file.')
  const config = parseConfig(readFileSync(path, 'utf8'))
  if (!isDeepStrictEqual(config, JSON.parse(JSON.stringify(sanitizeConfig(config))))) {
    throw new Error('The configuration requires credential cleanup.')
  }
  return config
}

export function selectLegacyRecovery(newestFirst: readonly string[]): Record<string, unknown> | undefined {
  for (const path of newestFirst) {
    try {
      if (!lstatSync(path).isFile()) continue
      const config = parseConfig(readFileSync(path, 'utf8'))
      if (!Object.hasOwn(config, 'settings')) continue
      sanitizeConfig(config)
      return config
    } catch {
      // Only an independently valid historical configuration can be authoritative.
    }
  }
  return undefined
}

export function recoverSanitizedConfig(
  destination: string,
  newestFirst: readonly string[],
  encryptedProfile: boolean
): string | undefined {
  for (const path of newestFirst) {
    let config: Record<string, unknown>
    try {
      config = readSanitizedConfig(path)
    } catch {
      continue
    }
    if (encryptedProfile && config.settings) {
      config.settings = { ...(config.settings as object), __encryptedSettings: true }
    }
    replaceFile(destination, JSON.stringify(config))
    return path
  }
  return undefined
}

/** The on-disk inventory is rescanned on retry. Rewrites preserve names and retention timestamps. */
export function retireHistoricalBackups(
  baseline: string,
  paths: readonly string[],
  checkpoint: (phase: 'rewrite' | 'remove', path: string) => void = () => {}
) {
  readSanitizedConfig(baseline)
  let pending = false
  for (const path of paths) {
    if (path === baseline) continue
    try {
      const stat = lstatSync(path)
      if (!stat.isFile()) {
        pending = true
        continue
      }
      // Treat a failed read as a cleanup failure. Only unusable contents may be retired.
      const source = readFileSync(path, 'utf8')
      let sanitized
      try {
        sanitized = sanitizeConfig(parseConfig(source))
      } catch {
        checkpoint('remove', path)
        unlinkSync(path)
        continue
      }
      const serialized = JSON.stringify(sanitized, null, 2)
      if (!isDeepStrictEqual(JSON.parse(source), JSON.parse(serialized))) {
        checkpoint('rewrite', path)
        replaceFile(path, serialized, stat)
      }
      readSanitizedConfig(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') pending = true
    }
  }
  return { pending }
}
