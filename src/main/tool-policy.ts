import { isMcpToolName } from '@shared/main-host-tools'
import type { SafetyLists } from '@shared/safety-lists'
import type { ToolActionClass } from '@shared/tool-admission'
import {
  classifyJudgeRunCommand,
  classifyRunCommandReadOnly,
  evaluateToolCallPolicy,
  mentionsProtectedToolResource,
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
  'list_session_attachments',
  'query_session_attachment',
  'read_session_attachment_parents',
  'view_image',
  'run_program',
  'web_search',
  'parse_link',
  'knowledge_base',
  'load_skill',
])

/** Mirrors the renderer's EXTERNAL_TOOLS class: local writes with no verified destination. */
const MAIN_HOST_EXTERNAL_TOOLS = new Set(['install_skill', 'delete_memory'])

const MAIN_HOST_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'save_memory', 'create_download'])

export function classifyMainHostToolAction(toolName: string, args: Record<string, unknown>): ToolActionClass | undefined {
  if (toolName === 'run_command') {
    return typeof args.command === 'string' && classifyRunCommandReadOnly(args.command).allowed ? 'read' : 'unverifiable'
  }
  if (toolName === 'user_exec' || toolName === 'code_execution') return 'unverifiable'
  // Mirrors the renderer: a script can do anything the page can; upload hands files to a site.
  if (toolName === 'browser') {
    if (args.command === 'run') return 'unverifiable'
    if (args.command === 'upload') return 'irreversible-external'
    return 'read'
  }
  // Scheduled tasks: listing reads; anything else changes the app's own task list.
  if (toolName === 'scheduled_tasks') return args.action === 'list' ? 'read' : 'reversible-write'
  if (MAIN_HOST_EXTERNAL_TOOLS.has(toolName)) return 'irreversible-external'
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
  approvalMode?: CommandApprovalMode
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
    // MCP tools get no reviewed action class: the shared remote-tool deny rule applies.
    ...(isMcpToolName(input.toolName) ? { unclassified: true } : {}),
    safety: input.safety,
    tainted: input.tainted ?? false,
    unattended: input.unattended ?? false,
    judge: input.judge ?? false,
    approved: input.approved ?? false,
    ...(input.approvalMode === undefined ? {} : { approvalMode: input.approvalMode }),
  })
}

/**
 * Main-host admission: the shared policy decision, including the session's
 * approval mode. The protected-resource, forbidden-effect, blocked-site and
 * taint checks apply in every mode.
 */
export function evaluateJudgeMainHostToolPolicy(input: {
  toolName: string
  args: Record<string, unknown>
  safety: SafetyLists
}): ToolPolicyDecision {
  const judgeAction =
    input.toolName === 'run_command'
      ? typeof input.args.command === 'string' && classifyJudgeRunCommand(input.args.command).allowed
        ? ('read' as const)
        : ('unverifiable' as const)
      : classifyMainHostToolAction(input.toolName, input.args)
  return evaluateToolCallPolicy({
    toolName: input.toolName,
    args: input.args,
    ...(judgeAction === undefined ? {} : { actionClass: judgeAction }),
    ...(isMcpToolName(input.toolName) ? { unclassified: true } : {}),
    safety: input.safety,
    tainted: false,
    unattended: false,
    judge: true,
    approved: true,
  })
}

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
  // A browser script acts as the user on the page, so it asks first outside Full Access, as on the renderer.
  if (
    decision.outcome === 'allowed' &&
    input.toolName === 'browser' &&
    input.args.command === 'run' &&
    !input.approved &&
    input.approvalMode !== 'full_access'
  ) {
    return { ...decision, outcome: 'approval-required', reason: 'Approve this browser script.' }
  }
  // A scheduled prompt runs later with nobody watching, so saving one asks first outside Full Access.
  if (
    decision.outcome === 'allowed' &&
    input.toolName === 'scheduled_tasks' &&
    (input.args.action === 'create' || input.args.action === 'update') &&
    !input.approved &&
    input.approvalMode !== 'full_access'
  ) {
    return { ...decision, outcome: 'approval-required', reason: 'Approve this scheduled task.' }
  }
  return decision
}
