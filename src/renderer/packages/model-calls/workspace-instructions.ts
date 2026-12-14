import {
  WORKSPACE_INSTRUCTIONS_MAX_DIRECTORIES,
  type WorkspaceInstructionsResult,
} from '@shared/types/workspace-instructions'
import {
  buildWorkspaceInstructionsPrompt,
  normalizeWorkspaceDirectory,
  normalizedWorkspaceDirectories,
} from '@shared/workspace-instructions-prompt'
import platform from '@/platform'

export { normalizeWorkspaceDirectory } from '@shared/workspace-instructions-prompt'

export async function buildWorkspaceInstructions(userWorkingDirectories?: string[]): Promise<string> {
  const directories = normalizedWorkspaceDirectories(userWorkingDirectories)
  if (directories.length === 0) return ''

  let result: WorkspaceInstructionsResult = {
    directories: directories.slice(0, WORKSPACE_INSTRUCTIONS_MAX_DIRECTORIES),
    files: [],
    skippedDirectoryCount: Math.max(0, directories.length - WORKSPACE_INSTRUCTIONS_MAX_DIRECTORIES),
    budgetExhausted: false,
  }
  try {
    if (platform.readWorkspaceInstructions) {
      result = await platform.readWorkspaceInstructions(userWorkingDirectories ?? [])
    }
  } catch {
    // Workspace instruction discovery is best-effort and must not block generation.
  }

  return buildWorkspaceInstructionsPrompt(result)
}