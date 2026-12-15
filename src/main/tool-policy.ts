import type { SafetyLists } from '@shared/safety-lists'
import type { ToolActionClass } from '@shared/tool-admission'
import {
  classifyRunCommandReadOnly,
  classifyVitestRunCommand,
  evaluateToolCallPolicy,
  isCommandAutoApprovable,
  mentionsProtectedToolResource,
  requiresCommandApproval,
  type ToolPolicyDecision,
} from '@shared/tool-policy'
import type { CommandApprovalMode } from '@shared/types/command-execution'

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
  // File tools address their target through a path argument, which the shared
  // source check (command/code) does not see; deny protected locations here.
  if (input.toolName !== 'run_command') {
    const filePath = input.args.file_path ?? input.args.path
    if (typeof filePath === 'string' && mentionsProtectedToolResource(filePath, input.safety.protectedFolders)) {
      return {
        outcome: 'denied',
        actionClass: actionClass ?? 'unverifiable',
        localOnly: false,
        reason: 'protected tool location',
      }
    }
  }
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

/**
 * Main-host admission: the shared policy decision plus the session's approval
 * mode for commands that are not an admitted read. Like the renderer, only
 * read-only commands and vitest runs skip the prompt (and never when listed
 * in alwaysAsk); the local-only tier only exempts the taint rule. The
 * renderer never supplies the mode, the approved flag or safety lists here.
 */
export function evaluateMainHostToolAdmission(input: {
  toolName: string
  args: Record<string, unknown>
  safety: SafetyLists
  approvalMode: CommandApprovalMode
  tainted?: boolean
  unattended?: boolean
  judge?: boolean
  approved?: boolean
}): ToolPolicyDecision {
  const decision = evaluateMainHostToolPolicy(input)
  if (decision.outcome !== 'allowed' || input.approved === true) return decision
  if (input.toolName !== 'run_command') return decision
  const command = typeof input.args.command === 'string' ? input.args.command : undefined
  if (command === undefined) return decision
  if (input.approvalMode === 'full_access') return decision
  const admittedRead =
    !requiresCommandApproval(command, input.safety.alwaysAskCommands) &&
    (classifyRunCommandReadOnly(command).allowed || classifyVitestRunCommand(command).allowed)
  if (admittedRead) return decision
  if (input.approvalMode === 'smart' && isCommandAutoApprovable(command)) return decision
  return {
    ...decision,
    outcome: 'approval-required',
    reason: 'Explicit approval is required for this command.',
  }
}
