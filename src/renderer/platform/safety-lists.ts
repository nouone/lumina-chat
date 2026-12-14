import { SAFETY_LISTS_CHANNEL, type SafetyListSnapshot, type SafetyListKey } from '@shared/safety-lists'

export const safetyLists = {
  list: (): Promise<SafetyListSnapshot> => window.electronAPI.invoke(SAFETY_LISTS_CHANNEL, { action: 'list' }),
  add: (list: SafetyListKey, entry: string): Promise<SafetyListSnapshot> =>
    window.electronAPI.invoke(SAFETY_LISTS_CHANNEL, { action: 'add', list, entry }),
  remove: (list: SafetyListKey, entry: string): Promise<SafetyListSnapshot> =>
    window.electronAPI.invoke(SAFETY_LISTS_CHANNEL, { action: 'remove', list, entry }),
  testUrl: (value: string): Promise<{ blocked: boolean }> =>
    window.electronAPI.invoke(SAFETY_LISTS_CHANNEL, { action: 'testUrl', value }),
  testPath: (value: string): Promise<{ blocked: boolean }> =>
    window.electronAPI.invoke(SAFETY_LISTS_CHANNEL, { action: 'testPath', value }),
}
