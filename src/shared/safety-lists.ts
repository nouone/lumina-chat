export const SAFETY_LISTS_CHANNEL = 'safety:lists'
export const SAFETY_SETTINGS_FILE = 'agent-safety-lists.json'

export const SAFETY_LIST_KEYS = ['blockedSites', 'protectedFolders', 'alwaysAskCommands'] as const
export type SafetyListKey = typeof SAFETY_LIST_KEYS[number]
export type SafetyLists = Record<SafetyListKey, readonly string[]>

export const DEFAULT_ALWAYS_ASK_COMMANDS: readonly string[] = Object.freeze(['rm', 'rmdir', 'remove-item', 'del'])

export function requiresCommandApproval(source: string, entries: readonly string[]): boolean {
  const text = source.toLowerCase().replace(/\s+/g, ' ')
  return entries.some((entry) => {
    const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^\\w.-])${escaped}(?=$|[^\\w.-])`).test(text)
  })
}

export interface SafetyListSnapshot {
  defaults: SafetyLists
  user: SafetyLists
  effective: SafetyLists
}

export type SafetyListRequest =
  | { action: 'list' }
  | { action: 'add' | 'remove'; list: SafetyListKey; entry: string }
  | { action: 'testUrl' | 'testPath'; value: string }
