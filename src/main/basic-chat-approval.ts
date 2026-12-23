import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  DEFAULT_BASIC_CHAT_APPROVAL_TIMEOUT_MS,
  type BasicChatApprovalPolicyContext,
  type BasicChatApprovalUiPayload,
} from '@shared/basic-chat-approvals'
import { UNVERIFIABLE_EFFECTS_WARNING } from '@shared/tool-policy'
import type { SafetyLists } from '@shared/safety-lists'
import type { SessionSettings, Settings } from '@shared/types'
import { type CommandApprovalMode, resolveCommandApprovalMode, type RunCommandShell } from '@shared/types/command-execution'
import type { ToolSet } from 'ai'

export interface BasicChatToolCallAdmissionInput {
  sessionId: string
  runId: string
  replyMessageId: string
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  workingDirectory?: string
  unattended?: boolean
  tainted?: boolean
  uiPayload?: BasicChatApprovalUiPayload
}

export interface BasicChatToolExecutionInput {
  sessionId: string
  runId: string
  replyMessageId: string
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  workingDirectory: string
  /** Durable session grants used for the sandbox route, never renderer-supplied. */
  workingDirectories?: string[]
  approvalMode?: CommandApprovalMode
  /** The reviewed UI payload of an approved call (carries the bound file version / retry reference). */
  uiPayload?: BasicChatApprovalUiPayload
  /** Run taint at execution time (PTC inner dispatch admission). */
  tainted?: boolean
  /** Unattended run (PTC inner dispatch admission). */
  unattended?: boolean
  /** The step the outer tool part belongs to (PTC nested projection). */
  stepIndex?: number
  /** The run's abort signal: an aborted call kills its child process tree and reports "Canceled by user". */
  signal?: AbortSignal
}

export type BasicChatToolExecutor = (input: BasicChatToolExecutionInput) => Promise<unknown>

export type BasicChatCommandRetryResolution =
  | { valid: true; retryOf: string }
  | { valid: false; error: string }

export type BasicChatCommandRetryResolver = (input: {
  sessionId: string
  command: string
  cwd: string
  shell: RunCommandShell
}) => BasicChatCommandRetryResolution

export interface BasicChatFileApprovalInput {
  sessionId: string
  toolName: string
  args: Record<string, unknown>
  workingDirectory: string
  workingDirectories: string[]
  approvalMode: CommandApprovalMode
}

export type BasicChatFileApprovalResult =
  | { status: 'allowed' }
  | { status: 'approval-required'; payload: BasicChatApprovalUiPayload }
  | { status: 'error'; result: unknown }

export interface BasicChatMcpToolInfo {
  serverId: string
  serverName: string
  /** Raw MCP tool name on its server. */
  toolName: string
  configRevision: string
  running: boolean
}

/** Main-owned MCP service view used by admission and answer revalidation. */
export interface BasicChatMcpHost {
  getAvailableTools(): ToolSet
  describeTool(normalizedToolName: string): BasicChatMcpToolInfo | undefined
  serverState(serverId: string): { configRevision: string; running: boolean } | undefined
}

export interface BasicChatApprovalOptions {
  /** Main effective safety lists; never supplied by a renderer for a main-host run. */
  readSafetyLists: () => SafetyLists
  /** Main-owned MCP service; absent when MCP tools are not offered. */
  mcp?: BasicChatMcpHost
  /** Tool execution seam; pass 2 tests inject a fake tool, pass 3 the real dispatcher. */
  executeTool?: BasicChatToolExecutor
  now?: () => number
  /** Main command-escalation reference lookup for a host-retry request. */
  resolveCommandRetry?: BasicChatCommandRetryResolver
  /** Main file-mutation admission: sandbox-routed and full-access writes need no approval. */
  fileMutationAdmission?: (input: BasicChatFileApprovalInput) => Promise<BasicChatFileApprovalResult> | BasicChatFileApprovalResult
  /** Revalidates that a previewed file edit is still bound to the current file version. */
  checkFileVersion?: (input: {
    sessionId: string
    filePath: string
    workingDirectory: string
    version: string
  }) => Promise<boolean> | boolean
  /** Main-host PTC bridge host (in-process PtcSupervisor wrapper); absent leaves run_program unoffered. */
  ptc?: import('./ptc/main-ptc-host').MainPtcHost
  /**
   * Main-owned web tools configuration (search provider settings, effective
   * blocked sites); absent leaves web_search and parse_link unoffered.
   */
  webTools?: import('./main-host-tool-executor').MainHostToolExecutorOptions['webTools']
  /**
   * Main-owned skills service (discovered-skill catalog, sandbox installer);
   * absent leaves load_skill and install_skill unoffered.
   */
  skills?: import('./main-host-tool-executor').MainHostToolExecutorOptions['skills']
  /**
   * Main-owned session-attachment retrieval (the RAG query functions the renderer
   * calls over IPC); absent leaves the three attachment tools unoffered.
   */
  attachmentRag?: import('./main-host-tool-executor').MainHostToolExecutorOptions['attachmentRag']
  /**
   * Main-owned session sandbox for create_download (and sandbox code execution once
   * ported); absent leaves those tools unoffered — the renderer's code-execution gate.
   */
  sandboxCode?: import('./main-host-tool-executor').MainHostToolExecutorOptions['sandboxCode']
  /**
   * save_memory / delete_memory for a session (Slice 7l.2): the core memory tools bound to the
   * main-owned store and the session's memory scope, or undefined when memory is off for it.
   */
  memory?: (copilotId: string | undefined) => Promise<{ tools: import('ai').ToolSet; description: string } | undefined>
  /** The conversation's built-in browser pages, shared with the side panel; absent without an app window. */
  browser?: (sessionId: string) => import('./built-in-browser').MainHostBrowser | undefined
  /** The knowledge_base tool for a session's attached knowledge base, or undefined when none is attached. */
  knowledgeBase?: (sessionId: string) => Promise<{ tools: import('ai').ToolSet } | undefined>
  /** The scheduled_tasks tool (Phase 2), or undefined before the scheduler starts. */
  scheduledTasks?: () => { tools: import('ai').ToolSet } | undefined
  /** Display-only push of the in-progress reply while a model step streams. */
  onReplyStream?: (event: import('@shared/basic-chat-runs').BasicChatReplyStreamEvent) => void
  /** Pushes run_program progress events (basic-chat:tool-progress). */
  onToolProgress?: (event: import('@shared/basic-chat-runs').BasicChatToolProgressEvent) => void
}

export function canonicalWorkingDirectory(directory: string): string {
  return path.resolve(directory)
}

export function canonicalWorkingDirectories(directories: readonly string[] | undefined): string[] {
  return [...new Set((directories ?? []).map(canonicalWorkingDirectory))].sort()
}

export function approvalArgumentsDigest(args: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex')
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

export function approvalPolicyContext(
  settings: SessionSettings,
  safety: SafetyLists,
  tainted = false
): BasicChatApprovalPolicyContext {
  return {
    approvalMode: resolveCommandApprovalMode(settings),
    workingDirectories: canonicalWorkingDirectories(settings.workingDirectories),
    safety: {
      blockedSites: [...safety.blockedSites].sort(),
      protectedFolders: [...safety.protectedFolders].sort(),
      alwaysAskCommands: [...safety.alwaysAskCommands].sort(),
    },
    tainted,
  }
}

/** Returns the changed part of the bound policy context, or undefined when identical. */
export function approvalPolicyDrift(
  bound: BasicChatApprovalPolicyContext,
  current: BasicChatApprovalPolicyContext
): string | undefined {
  if (bound.approvalMode !== current.approvalMode) return 'the approval mode changed'
  if (JSON.stringify(bound.workingDirectories) !== JSON.stringify(current.workingDirectories)) {
    return 'the granted working directories changed'
  }
  const sameList = (left: readonly string[], right: readonly string[]) =>
    JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
  if (
    !sameList(bound.safety.blockedSites, current.safety.blockedSites) ||
    !sameList(bound.safety.protectedFolders, current.safety.protectedFolders) ||
    !sameList(bound.safety.alwaysAskCommands, current.safety.alwaysAskCommands)
  ) {
    return 'the effective safety lists changed'
  }
  return undefined
}

export function resolveApprovalWorkingDirectory(
  input: Pick<BasicChatToolCallAdmissionInput, 'args' | 'workingDirectory'>,
  settings: SessionSettings
): string {
  const requested =
    input.workingDirectory ??
    (typeof input.args.workdir === 'string' && input.args.workdir.trim() ? input.args.workdir : undefined) ??
    settings.workingDirectories?.[0] ??
    process.cwd()
  return canonicalWorkingDirectory(requested)
}

export function approvalUiPayload(
  toolName: string,
  args: Record<string, unknown>,
  workingDirectory: string,
  escalation?: { sessionId: string; shell: RunCommandShell; resolveCommandRetry?: BasicChatCommandRetryResolver }
): BasicChatApprovalUiPayload {
  if (toolName === 'run_command') {
    const command = typeof args.command === 'string' ? args.command : ''
    const justification = typeof args.justification === 'string' ? args.justification : ''
    if (
      escalation?.resolveCommandRetry &&
      args.sandbox_permissions === 'danger-full-access' &&
      justification.trim().length > 0
    ) {
      const resolution = escalation.resolveCommandRetry({
        sessionId: escalation.sessionId,
        command,
        cwd: workingDirectory,
        shell: escalation.shell,
      })
      if (resolution.valid) {
        return {
          type: 'command_escalation_approval',
          command,
          retryOf: resolution.retryOf,
          justification,
          workdir: workingDirectory,
        }
      }
    }
    return {
      type: 'user_exec_approval',
      command,
      workdir: workingDirectory,
    }
  }
  if (toolName === 'write_file' || toolName === 'edit_file') {
    const filePath = typeof args.file_path === 'string' ? args.file_path : ''
    return {
      type: 'file_mutation_approval',
      title: `${toolName === 'write_file' ? 'Write file' : 'Edit file'}: ${filePath}`,
      preview: '',
    }
  }
  if (toolName === 'browser') {
    const code = typeof args.code === 'string' ? args.code : ''
    return {
      type: 'app_action_approval',
      action: 'browser.script',
      title: 'Approve browser script',
      preview: `${UNVERIFIABLE_EFFECTS_WARNING}\n\nWhile it runs, the page may reach any site that is not on your blocked list.\n\n${code}`,
    }
  }
  if (toolName === 'scheduled_tasks') {
    const schedule = args.schedule && typeof args.schedule === 'object' ? JSON.stringify(args.schedule) : '(unchanged)'
    return {
      type: 'app_action_approval',
      action: 'scheduled_tasks.save',
      title: `${args.action === 'update' ? 'Update' : 'Create'} scheduled task: ${typeof args.name === 'string' ? args.name : String(args.id ?? '')}`,
      preview: `This prompt will run on its own on a schedule, without you watching.\n\nSchedule: ${schedule}${typeof args.assistant === 'string' ? `\nAssistant: ${args.assistant}` : ''}\n\n${typeof args.prompt === 'string' ? args.prompt : '(prompt unchanged)'}`,
    }
  }
  throw new Error('No main-host approval payload is defined for this tool')
}

const MCP_ARGS_PREVIEW_MAX_LENGTH = 2_000

/** Bounded JSON preview of reviewed remote-tool arguments; never carries server secrets. */
export function mcpArgsPreview(args: Record<string, unknown>): string {
  let text: string
  try {
    text = JSON.stringify(args) ?? '{}'
  } catch {
    text = '{}'
  }
  return text.length > MCP_ARGS_PREVIEW_MAX_LENGTH ? `${text.slice(0, MCP_ARGS_PREVIEW_MAX_LENGTH)}…` : text
}

export function mcpToolApprovalPayload(info: BasicChatMcpToolInfo, args: Record<string, unknown>): BasicChatApprovalUiPayload {
  return {
    type: 'mcp_tool_approval',
    serverId: info.serverId,
    serverName: info.serverName,
    toolName: info.toolName,
    argsPreview: mcpArgsPreview(args),
  }
}

export function approvalTimeoutMs(settings: Settings | undefined): number {
  const minutes = settings?.runBudgets?.approvalMinutes
  return minutes === undefined ? DEFAULT_BASIC_CHAT_APPROVAL_TIMEOUT_MS : minutes * 60_000
}

export function findPausedToolPart(
  message: { contentParts: readonly unknown[] },
  toolCallId: string
): Record<string, unknown> | undefined {
  return message.contentParts.find(
    (part): part is Record<string, unknown> =>
      !!part && typeof part === 'object' && (part as { type?: unknown }).type === 'tool-call' &&
      (part as { toolCallId?: unknown }).toolCallId === toolCallId
  )
}

export function approvalDeniedResult(
  payload: BasicChatApprovalUiPayload,
  reason: string | undefined,
  expired = false
): unknown {
  if (payload.type === 'file_mutation_approval') {
    return {
      success: false,
      error: expired
        ? 'File mutation not applied. The approval expired.'
        : reason
          ? `File mutation denied: ${reason}`
          : 'File mutation denied by user.',
    }
  }
  if (payload.type === 'app_action_approval') {
    const what = payload.action === 'browser.script' ? 'Browser script' : 'Action'
    return {
      status: 'not_started',
      error: expired ? `${what} not run. The approval expired.` : reason ? `${what} denied: ${reason}` : `${what} denied by user.`,
    }
  }
  if (payload.type === 'mcp_tool_approval') {
    return {
      isError: true,
      error: expired
        ? 'MCP tool not run. The approval expired.'
        : reason
          ? `MCP tool denied: ${reason}`
          : 'MCP tool denied by user.',
    }
  }
  const commandDeniedMessage = expired
    ? 'Command not run. The approval expired.'
    : reason
      ? `Command denied: ${reason}`
      : 'Command denied by user.'
  return {
    success: false,
    exitCode: null,
    stdout: '',
    // `stderr` alone is not surfaced by the tool-part UI, which reads `error`;
    // set both to the same denial reason.
    stderr: commandDeniedMessage,
    error: commandDeniedMessage,
  }
}

