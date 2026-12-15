import type { SafetyLists } from '@shared/safety-lists'
import type { ToolActionClass } from '@shared/tool-admission'
import { classifyRunCommandReadOnly, evaluateToolCallPolicy, type ToolPolicyDecision } from '@shared/tool-policy'

const MAIN_HOST_READ_TOOLS = new Set([
  'read_file',
  'search_files',
  'list_files',
  'search_file',
  'search_uploaded_files',
  'read_uploaded_file',
  'view_image',
  'run_program',
])

const MAIN_HOST_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'save_memory', 'create_download'])

export function classifyMainHostToolAction(toolName: string, args: Record<string, unknown>): ToolActionClass | undefined {
  if (toolName === 'run_command') {
    return typeof args.command === 'string' && classifyRunCommandReadOnly(args.command).allowed ? 'read' : 'unverifiable'
  }
  if (MAIN_HOST_WRITE_TOOLS.has(toolName)) return 'reversible-write'
  if (MAIN_HOST_READ_TOOLS.has(toolName)) return 'read'
  return undefined
}

export function evaluateMainHostToolPolicy(input: {
  toolName: string
  args: Record<string, unknown>
  safety: SafetyLists
  tainted?: boolean
  unattended?: boolean
  judge?: boolean
  approved?: boolean
}): ToolPolicyDecision {
  const actionClass = classifyMainHostToolAction(input.toolName, input.args)
  return evaluateToolCallPolicy({
    toolName: input.toolName,
    args: input.args,
    ...(actionClass === undefined ? {} : { actionClass }),
    safety: input.safety,
    tainted: input.tainted ?? false,
    unattended: input.unattended ?? false,
    judge: input.judge ?? false,
    approved: input.approved ?? false,
  })
}
