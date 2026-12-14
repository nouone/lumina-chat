import { DEFAULT_ALWAYS_ASK_COMMANDS, type SafetyLists } from '@shared/safety-lists'
import { DEFAULT_BLOCKED_DOMAINS } from '@shared/blocked-sites'
import { safetyLists } from '@/platform/safety-lists'

export async function getEffectiveToolSafetyLists(): Promise<SafetyLists> {
  if (typeof window !== 'undefined' && window.electronAPI) return (await safetyLists.list()).effective
  return { blockedSites: DEFAULT_BLOCKED_DOMAINS, protectedFolders: [], alwaysAskCommands: DEFAULT_ALWAYS_ASK_COMMANDS }
}
