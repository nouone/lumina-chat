import { directoryFolderName, findDirectoryFolder, normalizeWorkingDirectory } from '@chatbox/core/application/session'
import type { SessionFolder, Settings } from '@shared/types'
import { normalizeProjectPrompt, resolveProjectPrompt } from '@shared/prompts/project-prompt'
import { v4 as uuidv4 } from 'uuid'
import { rendererApplication } from '@/app/renderer-application'
import { uiStore } from '../uiStore'

/**
 * Creates a project. With `workingDirectory`, Work Mode chats in that directory
 * are filed into it, an empty `name` falls back to the directory's name, and a
 * project that already collects the directory is returned instead of a new one.
 */
export async function createSessionFolder(name: string, workingDirectory?: string): Promise<SessionFolder | null> {
  const directory = workingDirectory ? normalizeWorkingDirectory(workingDirectory) : undefined
  const id = uuidv4()
  const folders = await rendererApplication.sessions.updateSessionFolders((current) => {
    if (findDirectoryFolder(current, directory)) return null
    const folderName = name || (directory ? directoryFolderName(directory, current) : '')
    if (!folderName) return null
    return [...current, { id, name: folderName, ...(directory ? { workingDirectory: directory } : {}) }]
  })
  const folder = findDirectoryFolder(folders, directory) ?? folders.find((item) => item.id === id) ?? null
  if (folder) uiStore.getState().setSessionFolderCollapsed(folder.id, false)
  return folder
}

export async function renameSessionFolder(folderId: string, name: string): Promise<void> {
  await rendererApplication.sessions.updateSessionFolders((folders) =>
    folders.map((folder) => (folder.id === folderId ? { ...folder, name } : folder))
  )
}

/**
 * The custom prompt of the project `folderId` files a chat in, read from the
 * live folder list so an edit applies to the next generation. `undefined` when
 * the chat has no project, the project is gone, or its prompt is blank.
 */
export async function getSessionProjectPrompt(folderId?: string, templates?: Settings['promptTemplates']): Promise<string | undefined> {
  if (!folderId) return undefined
  return resolveProjectPrompt(await rendererApplication.sessions.listSessionFolders(), folderId, templates)
}

/**
 * Stores a project's custom chat prompt. Blank or whitespace-only text removes
 * the field instead of storing it, so the project goes back to inheriting the
 * default chat prompt and no blank prompt is persisted. The write is keyed on
 * `folderId` against the live folder list, so a write queued for one project
 * can never land on another.
 */
export async function setSessionFolderPrompt(folderId: string, prompt: string, hasLegacyAssignment = false): Promise<void> {
  const next = normalizeProjectPrompt(prompt)
  await rendererApplication.sessions.updateSessionFolders((folders) =>
    folders.map((folder) => {
      if (folder.id !== folderId) return folder
      if (!next) {
        // Explicit inheritance prevents a cleared legacy assignment reappearing.
        if (hasLegacyAssignment) return { ...folder, prompt: '' }
        if (folder.prompt === undefined) return folder
        const { prompt: _removed, ...rest } = folder
        return rest
      }
      if (folder.prompt === next) return folder
      return { ...folder, prompt: next }
    })
  )
}

/** Removes the folder; its sessions are listed as unfiled again. */
export async function deleteSessionFolder(folderId: string): Promise<void> {
  await rendererApplication.sessions.updateSessionFolders((folders) =>
    folders.filter((folder) => folder.id !== folderId)
  )
  uiStore.getState().setSessionFolderCollapsed(folderId, false)
}

/**
 * Files a session into `folderId` (or unfiles it with `undefined`) and expands
 * the target folder so the moved session stays visible.
 */
export async function moveSessionToFolder(sessionId: string, folderId: string | undefined): Promise<void> {
  await rendererApplication.sessions.moveSessionToFolder(sessionId, folderId)
  if (folderId) uiStore.getState().setSessionFolderCollapsed(folderId, false)
}
