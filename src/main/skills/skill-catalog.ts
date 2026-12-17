/**
 * Main-owned skill discovery/loading shared by the skills IPC handlers and the
 * main-host work-mode tool executor. The name→path cache is rebuilt by
 * discovery and invalidated by every mutation (install/delete/builtin sync).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SkillInfo, SkillMetadata } from '@shared/types/skills'
import { app, BrowserWindow } from 'electron'
import { getLogger } from '../util'
import { discoverBuiltinSkills } from './builtin-sync'
import { discoverAgentSkills, discoverClaudeSkills, discoverSkills } from './discovery'
import { parseSkillFile } from './parser'
import { collectSkillFiles, MAX_SKILL_FILES } from './skill-files'
import { isValidSkillName } from './validation'

const log = getLogger('skills:catalog')

export function getSkillsDir(): string {
  return path.join(app.getPath('userData'), 'skills')
}

export function getClaudeSkillsDir(): string {
  return path.join(os.homedir(), '.claude', 'skills')
}

export function getAgentSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills')
}

// Module-level name→path cache for fast skill loading
let skillPathCache: Map<string, string> | null = null

export function invalidateSkillCache(): void {
  skillPathCache = null
}

/** Push the skills-change notice every open window listens for (renderer cache reset). */
export function notifySkillsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('skills:builtin-updated')
  }
}

/** All skills across the builtin, chatbox, claude and agents directories, in precedence order. */
export function discoverAllSkills(): SkillInfo[] {
  const builtinSkillInfos = discoverBuiltinSkills()
  const chatboxSkills = discoverSkills(getSkillsDir())
  const claimedNames = new Set([...builtinSkillInfos.map((s) => s.name), ...chatboxSkills.map((s) => s.name)])
  const claudeSkills = discoverClaudeSkills(getClaudeSkillsDir(), claimedNames)
  for (const s of claudeSkills) claimedNames.add(s.name)
  const agentSkills = discoverAgentSkills(getAgentSkillsDir(), claimedNames)
  return [...builtinSkillInfos, ...chatboxSkills, ...claudeSkills, ...agentSkills]
}

/** Rebuild the name→path cache and return the discovered list (the IPC discover side effect). */
export function refreshSkillCache(): SkillInfo[] {
  const allSkills = discoverAllSkills()
  skillPathCache = new Map(allSkills.map((s) => [s.name, s.path]))
  return allSkills
}

function getOrBuildSkillCache(): Map<string, string> {
  if (!skillPathCache) refreshSkillCache()
  return skillPathCache ?? new Map()
}

export interface LoadedSkillFile {
  metadata: SkillMetadata
  body: string
  skillRoot?: string
  files?: string[]
}

/** Load one discovered skill by name; null when it is absent or its SKILL.md cannot be parsed. */
export function loadSkillByName(name: string): LoadedSkillFile | null {
  if (!name || typeof name !== 'string') return null
  if (!isValidSkillName(name)) return null

  const loadFromPath = (skillPath: string): LoadedSkillFile | null => {
    const skillMdPath = path.join(skillPath, 'SKILL.md')
    if (!fs.existsSync(skillMdPath)) return null
    const parsed = parseSkillFile(skillMdPath)
    if (!parsed) return null
    const { files, truncated } = collectSkillFiles(skillPath)
    if (truncated) {
      log.warn(`skills:load: file list for "${name}" truncated to ${MAX_SKILL_FILES} entries`)
    }
    return { body: parsed.body, metadata: parsed.metadata, skillRoot: skillPath, files }
  }

  const skillPath = getOrBuildSkillCache().get(name)
  if (!skillPath) return null

  const result = loadFromPath(skillPath)
  if (result) return result

  // Stale cache — invalidate and retry once
  invalidateSkillCache()
  const retryPath = getOrBuildSkillCache().get(name)
  if (!retryPath) return null
  return loadFromPath(retryPath)
}
