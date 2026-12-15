import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  DEFAULT_BASIC_CHAT_APPROVAL_TIMEOUT_MS,
  type BasicChatApprovalPolicyContext,
  type BasicChatApprovalUiPayload,
} from '@shared/basic-chat-approvals'
import type { SafetyLists } from '@shared/safety-lists'
import type { SessionSettings, Settings } from '@shared/types'
import { resolveCommandApprovalMode } from '@shared/types/command-execution'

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
}

export type BasicChatToolExecutor = (input: BasicChatToolExecutionInput) => Promise<unknown>

export interface BasicChatApprovalOptions {
  /** Main effective safety lists; never supplied by a renderer for a main-host run. */
  readSafetyLists: () => SafetyLists
  /** Tool execution seam; pass 2 tests inject a fake tool, pass 3 the real dispatcher. */
  executeTool?: BasicChatToolExecutor
  now?: () => number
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

export function approvalPolicyContext(settings: SessionSettings, safety: SafetyLists): BasicChatApprovalPolicyContext {
  return {
    approvalMode: resolveCommandApprovalMode(settings),
    workingDirectories: canonicalWorkingDirectories(settings.workingDirectories),
    safety: {
      blockedSites: [...safety.blockedSites].sort(),
      protectedFolders: [...safety.protectedFolders].sort(),
      alwaysAskCommands: [...safety.alwaysAskCommands].sort(),
    },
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
  workingDirectory: string
): BasicChatApprovalUiPayload {
  if (toolName === 'run_command') {
    return {
      type: 'user_exec_approval',
      command: typeof args.command === 'string' ? args.command : '',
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
  throw new Error('No main-host approval payload is defined for this tool')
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
  return {
    success: false,
    exitCode: null,
    stdout: '',
    stderr: expired
      ? 'Command not run. The approval expired.'
      : reason
        ? `Command denied: ${reason}`
        : 'Command denied by user.',
  }
}

