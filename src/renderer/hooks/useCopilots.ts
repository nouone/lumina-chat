import type { CopilotDetail } from '@shared/types'
import { useAtomValue } from 'jotai'
import { useCallback, useMemo } from 'react'
import {
  addOrUpdateMyCopilot,
  type CopilotMemoryOwner,
  copilotMemoryOwnersAtom,
  disableCopilotMemory,
  enableCopilotMemory,
  myCopilotsAtom,
  readCopilotMemoryEnabled,
  removeMyCopilot,
} from '@/stores/copilotStore'

export function useMyCopilots() {
  const copilots = useAtomValue(myCopilotsAtom)

  // Sort my copilots: starred first
  const sortedCopilots = useMemo(() => {
    return [...copilots.filter((item) => item.starred), ...copilots.filter((item) => !item.starred)]
  }, [copilots])

  const addOrUpdate = (target: CopilotDetail) => {
    addOrUpdateMyCopilot(target).catch((error) => console.error('useMyCopilots: failed to save copilot', error))
  }

  const remove = (id: string) => {
    removeMyCopilot(id).catch((error) => console.error('useMyCopilots: failed to remove copilot', error))
  }

  return {
    copilots: sortedCopilots,
    addOrUpdate,
    remove,
  }
}

/** Which copilots keep their own memory list, and how to change that. */
export function useCopilotMemory() {
  const owners = useAtomValue(copilotMemoryOwnersAtom)

  const isEnabled = useCallback((copilotId: string) => owners.some((owner) => owner.id === copilotId), [owners])

  const setEnabled = (owner: CopilotMemoryOwner, enabled: boolean) => {
    const update = enabled ? enableCopilotMemory(owner) : disableCopilotMemory(owner.id)
    update.catch((error) => console.error('useCopilotMemory: failed to save memory ownership', error))
  }

  return { owners, isEnabled, readEnabled: readCopilotMemoryEnabled, setEnabled }
}


