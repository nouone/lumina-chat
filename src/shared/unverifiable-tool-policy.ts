import { SAFETY_SETTINGS_FILE } from './safety-lists'

export const UNVERIFIABLE_EFFECTS_WARNING =
  "Effects can't be verified; payment and credential protections are best-effort for this action."

export const SHELL_NETWORK_WARNING = "Network destinations aren't checked against blocked sites"

export function mentionsProtectedToolResource(source: string, protectedFolders: readonly string[] = []): boolean {
  const normalized = source.toLowerCase().replaceAll('\\', '/')
  return normalized.includes(SAFETY_SETTINGS_FILE) ||
    protectedFolders.some((folder) => normalized.includes(folder.toLowerCase().replaceAll('\\', '/'))) ||
    /(?:appdata\/roaming|%appdata%|\$env:appdata|\$\{?appdata\}?)\s*\/\s*(?:wao|lumina chat|xyz\.chatboxapp\.ce)(?=$|[^\w.])/.test(normalized)
    || /(?:^|[^\w.])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.netrc|\.npmrc|\.git-credentials|credential manager|credentials? store)(?=$|[^\w.])/.test(normalized)
}

export function mentionsForbiddenToolEffect(source: string): boolean {
  return /(?:credential\.password|set-mppreference|\/payments?\/(?:send|confirm)|\/transfer\/(?:send|confirm)|change[-_ ]?password|(?:card|bank|passport)[-_ ]?number)/i.test(source)
}
