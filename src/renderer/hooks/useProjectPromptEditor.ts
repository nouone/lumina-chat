import { useCallback, useEffect, useRef, useState } from 'react'
import type { Settings } from '@shared/types'
import type { ProjectPromptSource } from '@shared/prompts/project-prompt'
import { resolveProjectPrompt } from '@shared/prompts/project-prompt'
import { setSessionFolderPrompt } from '@/stores/session/folders'

/** Mirrors the settings store's own write debounce window (StoreStorage). */
const WRITE_DELAY_MS = 500

export interface ProjectPromptEditor {
  /** Text to show for the selected project; an unsaved edit wins over storage. */
  value: string
  /** Records the edit and (re)arms the debounced write for THIS project. */
  change: (text: string) => void
  /** Writes every pending edit now — call before switching project or unmounting. */
  flush: () => void
}

/**
 * Edit-state for the per-project prompts in Chat Settings.
 *
 * Pending edits are held per project id, and each queued write carries the id
 * of the project that was selected when the keystroke happened. Switching
 * projects therefore cannot lose an edit or write one project's text onto
 * another, and closing the settings page flushes whatever is still queued.
 */
export function useProjectPromptEditor(
  folders: readonly ProjectPromptSource[] | undefined,
  selectedFolderId: string,
  templates: Settings['promptTemplates'] = []
): ProjectPromptEditor {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const pending = useRef(new Map<string, { text: string; legacy: boolean }>())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    if (!pending.current.size) return
    const writes = Array.from(pending.current.entries())
    pending.current.clear()
    for (const [folderId, { text, legacy }] of writes) {
      const write = legacy ? setSessionFolderPrompt(folderId, text, true) : setSessionFolderPrompt(folderId, text)
      void write.catch(console.error)
    }
  }, [])

  useEffect(() => flush, [flush])

  const change = useCallback(
    (text: string) => {
      if (!selectedFolderId) return
      setDrafts((current) => (current[selectedFolderId] === text ? current : { ...current, [selectedFolderId]: text }))
      pending.current.set(selectedFolderId, { text, legacy: templates.some((item) => item.assignedFolderId === selectedFolderId) })
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = setTimeout(flush, WRITE_DELAY_MS)
    },
    [flush, selectedFolderId, templates]
  )

  return {
    value: drafts[selectedFolderId] ?? resolveProjectPrompt(folders, selectedFolderId, templates) ?? '',
    change,
    flush,
  }
}
