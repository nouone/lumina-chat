import { mentionsBlockedSite } from '@shared/blocked-sites'
import { ToolPolicyError } from '@shared/tool-admission'
import { mentionsProtectedToolResource } from '@shared/unverifiable-tool-policy'
import { effectiveBlockedSites, effectiveProtectedFolders } from './safety-list-settings'
import { assertToolPathAllowed } from './tool-protected-paths'

export function assertDesktopToolPathAllowed(target: string, profile: (() => string) | undefined, recursive = false): void {
  if (process.env.VITE_RUN_HISTORY !== '1') return
  assertToolPathAllowed(target, effectiveProtectedFolders(profile?.()), recursive)
}

export function assertDesktopToolSourceAllowed(source: string): void {
  if (process.env.VITE_RUN_HISTORY !== '1') return
  if (mentionsBlockedSite(source, effectiveBlockedSites())) throw new ToolPolicyError('blocked site')
  if (mentionsProtectedToolResource(source, effectiveProtectedFolders())) throw new ToolPolicyError('protected tool location')
}
