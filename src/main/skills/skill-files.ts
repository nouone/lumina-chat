import fs from 'node:fs'
import path from 'node:path'

/** Max number of auxiliary files listed per skill, so large skills don't stuff too many paths into session data. */
export const MAX_SKILL_FILES = 200

/** Whitelisted subdirectories allowed for recursive inclusion, matching the Agent Skills convention (other top-level directories aren't descended into). */
const SKILL_FILE_SUBDIRS = new Set(['references', 'scripts', 'assets'])

/**
 * List auxiliary files under a skill directory that the model can reference (relative POSIX paths).
 *
 * Only top-level files and whitelisted subdirectories (assets/references/scripts) are included, with a total cap:
 * `skills:load` applies to all sources (including skills installed from GitHub repos); recursing the whole
 * directory unbounded would let a skill carrying node_modules/large repos write thousands of paths into
 * session/message via load_skill, violating the 'small tool results / compact session data' convention.
 */
export function collectSkillFiles(skillPath: string): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let truncated = false

  const pushFile = (entryPath: string): void => {
    const relativePath = path.relative(skillPath, entryPath)
    if (relativePath === 'SKILL.md' || relativePath === 'source.json') return
    files.push(relativePath.split(path.sep).join('/'))
  }

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= MAX_SKILL_FILES) {
        truncated = true
        return
      }
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(entryPath)
        continue
      }
      if (!entry.isFile()) continue
      pushFile(entryPath)
    }
  }

  for (const entry of fs.readdirSync(skillPath, { withFileTypes: true })) {
    if (files.length >= MAX_SKILL_FILES) {
      truncated = true
      break
    }
    const entryPath = path.join(skillPath, entry.name)
    if (entry.isDirectory()) {
      if (SKILL_FILE_SUBDIRS.has(entry.name)) walk(entryPath)
      continue
    }
    if (!entry.isFile()) continue
    pushFile(entryPath)
  }

  files.sort()
  return { files, truncated }
}
