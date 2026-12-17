import type { JSONSchema7 } from '@ai-sdk/provider'

// The skill tool definitions shared between the renderer session tool builder
// (stores/session/tools-builder.ts) and the main-host work-mode toolset. Only
// the executor differs per host; description, schema, and result shape must
// stay identical so the model behaves the same everywhere.

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export const LOAD_SKILL_TOOL_DESCRIPTION =
  "Load a skill by name to get its full instructions. Call this when the user's request " +
  'matches an available skill. Available skills are listed in the system instructions.'

export const loadSkillInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description: 'The name of the skill to load',
    },
  },
  required: ['name'],
  additionalProperties: false,
}

export const INSTALL_SKILL_TOOL_DESCRIPTION =
  'Install a skill from a prepared sandbox directory containing a valid SKILL.md with name and description fields. ' +
  'Prepare it as described under Installing Skills. The skill is auto-enabled after installation.'

export const installSkillInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    sandboxPath: {
      type: 'string',
      description: 'Path to the skill directory (must contain SKILL.md)',
    },
    sourceInfo: {
      type: 'string',
      description: 'Where the skill came from (URL, repo, etc.) for tracking',
    },
  },
  required: ['sandboxPath'],
  additionalProperties: false,
}

/** Model-facing install_skill result text; identical on the renderer and main-host paths. */
export function formatInstallSkillOutput(output: unknown): string {
  const record = output !== null && typeof output === 'object' && !Array.isArray(output) ? (output as Record<string, unknown>) : null
  const error = typeof record?.error === 'string' ? record.error : undefined
  if (error) return `Error: ${error}`
  const message = typeof record?.message === 'string' ? record.message : undefined
  if (message) return `Status: success\nMessage: ${message}`
  if (message === '') return 'Skill installation completed.'
  return JSON.stringify(output) ?? String(output)
}
