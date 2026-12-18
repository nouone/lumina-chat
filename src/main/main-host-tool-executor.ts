import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BasicChatFileApprovalInput, BasicChatFileApprovalResult, BasicChatToolExecutionInput } from './basic-chat-approval'
import {
  applyCommandOutputFilter,
  normalizeCommandOutputFilter,
  type RawCommandOutputFilter,
} from '@shared/command-output-filter'
import { compactFileEditSummary } from '@shared/file-edit-summary'
import { type FileEditResult, type TextEdit } from '@shared/file-edits'
import { buildEditStats, buildWriteStats } from '@shared/file-mutation-stats'
import {
  isMcpToolName,
  MAIN_HOST_ATTACHMENT_RAG_TOOLS,
  normalizeEditArguments,
  RUN_COMMAND_MAX_TIMEOUT_MS,
  runCommandShell,
  USER_CANCELED_ERROR,
} from '@shared/main-host-tools'
import { buildSessionAttachmentQueryPlan } from '@shared/session-attachment-rag/attachment-rag-tools'
import { remapPhantomHomePath } from '@shared/sandbox/phantom-home-path'
import type { SessionAttachmentQueryPlan } from '@shared/types'
import type { CommandApprovalMode } from '@shared/types/command-execution'
import { isUploadedFilePath } from '@shared/uploaded-file-tools'
import { resolveFailedCommandRetry } from './command-execution-policy'
import { editTextFile, writeTextFile } from './file-mutations'
import { runRipgrepSearch } from './ripgrep-search'
import { effectiveProtectedFolders } from './safety-list-settings'
import {
  editFile,
  getStatus,
  initSandboxWithTempDir,
  listDir,
  readFile,
  resolveSandboxWorkingDir,
  runSandboxCommand,
  searchFiles,
  writeFile,
} from './sandbox/manager'
import { executeUserExecCommand } from './skills/user-exec-runner'
import { persistSandboxArtifact } from './sandbox/persist-artifact'
import { assertToolPathAllowed } from './tool-protected-paths'
import { checkFsReadBoundary, checkFsSearchBoundary } from './fs-search-boundary'
import { evaluateJudgeMainHostToolPolicy } from './tool-policy'
import type { SafetyLists } from '@shared/safety-lists'
import {
  executeMainHostParseLink,
  executeMainHostWebSearch,
  type MainHostWebToolsOptions,
} from './web-search-tools'

const READ_MAX_LINES = 2000
const READ_DEFAULT_LINES = 500
const READ_MAX_LINE_LENGTH = 2000
const LIST_MAX_ENTRIES = 200
const MAX_INLINE_OUTPUT_LENGTH = 12_000
const DEFAULT_TIMEOUT_MS = 120_000

function isAbsoluteToolPath(filePath: string): boolean {
  return path.isAbsolute(filePath) || filePath.startsWith('/')
}

function isInsideDirectory(directory: string | null | undefined, target: string): boolean {
  if (!directory) return false
  const relative = path.relative(path.resolve(directory), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Whether a file-tool path is routed through the session sandbox rather than the host filesystem. */
export function mainHostFileUsesSandbox(
  sessionId: string,
  filePath: string,
  workingDirectories: readonly string[] | undefined = []
): boolean {
  if (!isAbsoluteToolPath(filePath)) return true
  const sandboxRoot = getStatus(sessionId).workingDirectory ?? resolveSandboxWorkingDir(sessionId)
  if (isInsideDirectory(sandboxRoot, filePath)) return true
  return workingDirectories.some((directory) => directory.trim().length > 0 && isInsideDirectory(directory, filePath))
}

async function ensureSandbox(
  sessionId: string,
  workingDirectories: readonly string[] | undefined
): Promise<{ workingDirectory?: string; error?: string }> {
  const status = getStatus(sessionId)
  if (status.state === 'initialized' && status.workingDirectory) return { workingDirectory: status.workingDirectory }
  const result = await initSandboxWithTempDir(
    sessionId,
    (workingDirectories ?? []).filter((directory) => directory.trim().length > 0)
  )
  return result.success ? { workingDirectory: result.workingDirectory } : { error: result.error ?? 'Sandbox setup failed' }
}

function assertHostPathAllowed(resolved: string): void {
  assertToolPathAllowed(resolved, effectiveProtectedFolders())
}

function editToolResult(result: FileEditResult, filePath: string) {
  if (!result.success) return result
  const { version: _version, ...summary } = result
  return { ...compactFileEditSummary(summary), file_path: filePath }
}

export async function readHostFile(
  filePath: string,
  offset: number | undefined,
  limit: number | undefined
): Promise<unknown> {
  try {
    const resolved = path.resolve(filePath)
    assertHostPathAllowed(resolved)
    const stat = await fs.stat(resolved)
    if (!stat.isFile()) return { success: false, error: 'Path is not a file' }
    const text = await fs.readFile(resolved, 'utf8')
    const lines = text.split('\n')
    const startLine = Math.max(1, Math.floor(offset ?? 1))
    const safeLimit = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(limit ?? READ_DEFAULT_LINES)))
    const selected = lines.slice(startLine - 1, startLine - 1 + safeLimit)
    const truncatedLineCount = selected.filter((line) => line.length > READ_MAX_LINE_LENGTH).length
    return {
      success: true,
      content: selected
        .map((line) => (line.length > READ_MAX_LINE_LENGTH ? `${line.slice(0, READ_MAX_LINE_LENGTH - 3)}...` : line))
        .join('\n'),
      startLine,
      endLine: selected.length > 0 ? startLine + selected.length - 1 : startLine,
      totalLines: lines.length,
      ...(truncatedLineCount > 0 ? { truncatedLineCount } : {}),
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function listHostDirectory(dirPath: string): Promise<unknown> {
  try {
    const resolved = path.resolve(dirPath)
    assertHostPathAllowed(resolved)
    const entries = await fs.readdir(resolved, { withFileTypes: true })
    const rows = await Promise.all(
      entries.slice(0, LIST_MAX_ENTRIES).map(async (entry) => {
        const entryPath = path.join(resolved, entry.name)
        const stat = await fs.stat(entryPath).catch(() => null)
        const type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other'
        return `${type}\t${stat?.size ?? 0}\t${entry.name}`
      })
    )
    const suffix =
      entries.length > LIST_MAX_ENTRIES ? `\n... ${entries.length - LIST_MAX_ENTRIES} more entries` : ''
    return { success: true, content: rows.join('\n') + suffix }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function searchHostFiles(input: {
  dirPath: string
  pattern: string
  regex?: boolean
  include?: string
}): Promise<unknown> {
  try {
    const resolved = path.resolve(input.dirPath)
    assertHostPathAllowed(resolved)
    return await runRipgrepSearch({
      root: resolved,
      pattern: input.pattern,
      regex: input.regex,
      include: input.include,
    })
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function normalizeTimeout(timeout: unknown): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT_MS
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new Error('timeout must be a positive number')
  }
  return Math.min(Math.floor(timeout), RUN_COMMAND_MAX_TIMEOUT_MS)
}

function compactCommandOutput(stdout: string, stderr: string): { stdout: string; stderr: string } {
  if (stdout.length + stderr.length <= MAX_INLINE_OUTPUT_LENGTH) return { stdout, stderr }
  const stdoutBudget = stderr ? Math.floor(MAX_INLINE_OUTPUT_LENGTH / 2) : MAX_INLINE_OUTPUT_LENGTH
  const stderrBudget = stdout ? MAX_INLINE_OUTPUT_LENGTH - stdoutBudget : MAX_INLINE_OUTPUT_LENGTH
  return { stdout: stdout.slice(0, stdoutBudget), stderr: stderr.slice(0, stderrBudget) }
}

function nativeEdits(args: Record<string, unknown>): TextEdit[] {
  const normalized = normalizeEditArguments(args) as { edits?: Array<{ old_text?: unknown; new_text?: unknown }> }
  return (normalized.edits ?? [])
    .filter(
      (edit): edit is { old_text: string; new_text: string } =>
        !!edit && typeof edit.old_text === 'string' && typeof edit.new_text === 'string'
    )
    .map((edit) => ({ search: edit.old_text, replace: edit.new_text }))
}

/**
 * Previews and classifies a main-host file mutation. Sandbox-routed paths and
 * Full Access need no approval; a host write needs one, and a host edit binds
 * the previewed content version so a stale review cannot modify a changed file.
 */
export async function mainHostFileMutationAdmission(
  input: BasicChatFileApprovalInput
): Promise<BasicChatFileApprovalResult> {
  if (input.toolName !== 'write_file' && input.toolName !== 'edit_file') return { status: 'allowed' }
  if (input.approvalMode === 'full_access') return { status: 'allowed' }
  const filePath = input.args.file_path
  if (typeof filePath !== 'string' || !filePath.trim()) return { status: 'allowed' }
  if (mainHostFileUsesSandbox(input.sessionId, filePath, input.workingDirectories)) return { status: 'allowed' }
  if (input.toolName === 'write_file') {
    return {
      status: 'approval-required',
      payload: {
        type: 'file_mutation_approval',
        title: `Write file: ${filePath}`,
        preview: '',
        stats: buildWriteStats(typeof input.args.content === 'string' ? input.args.content : ''),
      },
    }
  }
  const edits = nativeEdits(input.args)
  if (edits.length === 0) return { status: 'allowed' }
  const resolved = path.resolve(filePath)
  try {
    assertHostPathAllowed(resolved)
  } catch (error) {
    return { status: 'error', result: { error: error instanceof Error ? error.message : String(error) } }
  }
  const preview = await editTextFile({ filePath: resolved, edits, dryRun: true })
  if (!preview.success) return { status: 'error', result: preview }
  if (!preview.changed) return { status: 'allowed' }
  if (!preview.version) {
    return { status: 'error', result: { error: 'This platform cannot bind an edit approval to the file version.' } }
  }
  const stats =
    preview.addedLines !== undefined && preview.removedLines !== undefined
      ? { mode: 'edit' as const, edits: edits.length, addedLines: preview.addedLines, removedLines: preview.removedLines }
      : { ...buildEditStats(edits.map((edit) => ({ old_text: edit.search, new_text: edit.replace }))), approximate: true }
  return {
    status: 'approval-required',
    payload: {
      type: 'file_mutation_approval',
      title: `Edit file: ${filePath}`,
      preview: preview.diff ?? '',
      stats,
      editPreview: { version: preview.version, ...(preview.diffTruncated ? { diffTruncated: true } : {}) },
    },
  }
}

/** Main-side check that the file still has the content version the user reviewed. */
export async function mainHostFileVersionMatches(input: {
  filePath: string
  workingDirectory: string
  version: string
}): Promise<boolean> {
  try {
    const resolved = path.resolve(input.workingDirectory, input.filePath)
    const content = await fs.readFile(resolved, 'utf8')
    return createHash('sha256').update(content).digest('hex') === input.version
  } catch {
    return false
  }
}

function approvalModeFor(input: BasicChatToolExecutionInput): CommandApprovalMode {
  return input.approvalMode ?? 'smart'
}

async function executeRunCommand(input: BasicChatToolExecutionInput): Promise<unknown> {
  const args = input.args
  const command = typeof args.command === 'string' ? args.command : ''
  if (!command.trim()) throw new Error('command must not be empty')
  // Stop already landed before this call started: never spawn.
  if (input.signal?.aborted) {
    return {
      success: false,
      exitCode: 130,
      stdout: '',
      stderr: '',
      cwd: input.workingDirectory,
      sandboxed: false,
      cancelled: true,
      error: USER_CANCELED_ERROR,
    }
  }
  const platformShell = runCommandShell(process.platform)
  if (args.shell !== undefined && args.shell !== platformShell) {
    throw new Error(`run_command uses ${platformShell} on this platform`)
  }
  if (args.workdir !== undefined && (typeof args.workdir !== 'string' || !args.workdir.trim())) {
    throw new Error('workdir must not be empty')
  }
  const timeout = normalizeTimeout(args.timeout)
  const workingDirectories = input.workingDirectories ?? []
  const baseCwd = workingDirectories[0] ?? input.workingDirectory
  const cwd = args.workdir
    ? path.resolve(baseCwd, args.workdir as string)
    : path.resolve(baseCwd)
  const fullAccess = approvalModeFor(input) === 'full_access'
  const approvedRetryOf =
    input.uiPayload?.type === 'command_escalation_approval' ? input.uiPayload.retryOf : undefined
  const rawFilter = args.output_filter as RawCommandOutputFilter | undefined
  const outputFilter = rawFilter === undefined ? undefined : normalizeCommandOutputFilter(rawFilter)
  let result: unknown
  if (process.platform !== 'win32' && !fullAccess && !approvedRetryOf) {
    const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
    if (sandbox.workingDirectory) {
      try {
        const sandboxWorkdir = (args.workdir as string | undefined) ?? workingDirectories[0] ?? sandbox.workingDirectory
        const sandboxed = await runSandboxCommand({
          command,
          shell: platformShell,
          workdir: sandboxWorkdir,
          timeout,
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
          ...(input.signal ? { signal: input.signal } : {}),
        })
        const output = outputFilter
          ? applyCommandOutputFilter(sandboxed.stdout, sandboxed.stderr, outputFilter)
          : undefined
        result = {
          success: sandboxed.exitCode === 0,
          exitCode: sandboxed.exitCode,
          stdout: output?.stdout ?? sandboxed.stdout,
          stderr: output?.stderr ?? sandboxed.stderr,
          cwd: sandboxed.cwd ?? cwd,
          sandboxed: true,
          ...(output ? { outputFilter: output.summary } : {}),
          ...(sandboxed.sandbox?.denied ? { sandboxDenied: true } : {}),
          ...(sandboxed.retryOf ? { retryAvailable: true } : {}),
          ...(input.signal?.aborted ? { cancelled: true, error: USER_CANCELED_ERROR } : {}),
        }
      } catch {
        // A sandbox runtime failure is recoverable through the host path below.
      }
    }
  }
  if (result === undefined) {
    const host = await executeUserExecCommand({
      command,
      cwd,
      baseCwd,
      timeout,
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      approvalSource: fullAccess ? 'full_access' : 'user',
      shell: platformShell,
      ...(approvedRetryOf ? { retryOf: approvedRetryOf } : {}),
      ...(outputFilter ? { outputFilter: rawFilter } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      injectBundledNode: true,
    })
    const output = compactCommandOutput(host.stdout, host.stderr)
    const escalationRequested =
      args.sandbox_permissions === 'danger-full-access' || args.justification !== undefined
    result = {
      success: host.success,
      exitCode: host.exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      cwd: host.cwd ?? cwd,
      sandboxed: false,
      ...(host.cancelled ? { cancelled: true, error: USER_CANCELED_ERROR } : {}),
      ...(host.outputFile ? { outputFile: host.outputFile } : {}),
      ...(host.outputFilter ? { outputFilter: host.outputFilter } : {}),
      ...(escalationRequested && !approvedRetryOf
        ? { escalationIgnored: fullAccess ? 'full_access' : 'no_matching_failure' }
        : {}),
    }
  }
  return result
}

async function executeFileTool(input: BasicChatToolExecutionInput): Promise<unknown> {
  const args = input.args
  const workingDirectories = input.workingDirectories ?? []
  const sandboxRoute = (filePath: string) => mainHostFileUsesSandbox(input.sessionId, filePath, workingDirectories)
  switch (input.toolName) {
    case 'read_file': {
      const filePath = typeof args.file_path === 'string' ? args.file_path : ''
      if (!filePath.trim()) return { error: 'file_path must be a non-empty string.' }
      const offset = typeof args.offset === 'number' ? args.offset : undefined
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      if (!sandboxRoute(filePath)) return await readHostFile(filePath, offset, limit)
      const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
      if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
      const result = await readFile(filePath, input.sessionId, {
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      return result.success ? result : { error: result.error ?? `File not found: ${filePath}` }
    }
    case 'list_files': {
      const dirPath = typeof args.path === 'string' ? args.path : ''
      if (!dirPath.trim()) return { error: 'path must be a non-empty string.' }
      if (!sandboxRoute(dirPath)) return await listHostDirectory(dirPath)
      const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
      if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
      const result = await listDir(dirPath, input.sessionId)
      return result.success ? { content: result.content ?? '' } : { error: result.error }
    }
    case 'search_files': {
      const dirPath = typeof args.path === 'string' ? args.path : ''
      const query = typeof args.query === 'string' ? args.query : ''
      if (!dirPath.trim()) return { error: 'path must be a non-empty string.' }
      const regex = typeof args.regex === 'boolean' ? args.regex : undefined
      const include = typeof args.include === 'string' ? args.include : undefined
      if (!sandboxRoute(dirPath)) {
        return await searchHostFiles({ dirPath, pattern: query, regex, include })
      }
      const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
      if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
      const result = await searchFiles(query, dirPath, { regex, include }, input.sessionId)
      return result.success ? { content: result.content ?? '' } : { error: result.error }
    }
    case 'write_file': {
      const filePath = typeof args.file_path === 'string' ? args.file_path : ''
      const content = typeof args.content === 'string' ? args.content : ''
      if (!filePath.trim()) return { error: 'file_path must be a non-empty string.' }
      if (sandboxRoute(filePath)) {
        const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
        if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
        const result = await writeFile(filePath, content, input.sessionId)
        return result.success ? { success: true, file_path: filePath } : { error: result.error }
      }
      try {
        const resolved = path.resolve(filePath)
        assertHostPathAllowed(resolved)
        await writeTextFile(resolved, content)
        return { success: true, file_path: filePath }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    case 'edit_file': {
      const filePath = typeof args.file_path === 'string' ? args.file_path : ''
      if (!filePath.trim()) {
        return { success: false, errorCode: 'INVALID_EDIT', error: 'file_path must be a non-empty string.' }
      }
      const edits = nativeEdits(args)
      if (edits.length === 0) return { error: 'Provide edits[] or both old_text and new_text.' }
      const expectedVersion =
        input.uiPayload?.type === 'file_mutation_approval' ? input.uiPayload.editPreview?.version : undefined
      const request = { edits, ...(expectedVersion ? { expectedVersion } : {}) }
      if (sandboxRoute(filePath)) {
        const sandbox = await ensureSandbox(input.sessionId, workingDirectories)
        if (!sandbox.workingDirectory) {
          return { success: false, errorCode: 'SANDBOX_UNAVAILABLE' }
        }
        return editToolResult(await editFile(filePath, request, input.sessionId), filePath)
      }
      try {
        const resolved = path.resolve(filePath)
        assertHostPathAllowed(resolved)
        return editToolResult(await editTextFile({ ...request, filePath: resolved }), filePath)
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    default:
      throw new Error(`Tool "${input.toolName}" is not available`)
  }
}

export type JudgeHostToolResult =
  | { status: 'allowed'; result: unknown }
  | { status: 'denied'; error: string }

function resolveJudgePath(roots: readonly string[], target: string): string {
  if (path.isAbsolute(target) || target.startsWith('/')) return path.resolve(target)
  return path.resolve(roots[0], target)
}

/**
 * Slice 7h: read-only Judge inner call. Boundary, classification and policy
 * are enforced here against durable roots; there is no approval route and the
 * result is either an allowed read result or a denial string for the program.
 */
export async function executeJudgeHostTool(
  input: BasicChatToolExecutionInput,
  judge: { roots: string[]; safety: SafetyLists }
): Promise<JudgeHostToolResult> {
  if (input.toolName !== 'read_file' && input.toolName !== 'search_files' && input.toolName !== 'run_command') {
    return { status: 'denied', error: `Tool "${input.toolName}" is not available to the Judge.` }
  }
  const policy = evaluateJudgeMainHostToolPolicy({
    toolName: input.toolName,
    args: input.args,
    safety: judge.safety,
  })
  if (policy.outcome === 'denied') {
    return { status: 'denied', error: policy.reason ?? 'The Judge call was denied by policy.' }
  }
  if (input.toolName === 'run_command') {
    const command = typeof input.args.command === 'string' ? input.args.command : ''
    if (!command.trim()) return { status: 'denied', error: 'command must not be empty' }
    const roots = judge.roots.filter((root) => typeof root === 'string' && root.trim().length > 0)
    if (!roots.length) {
      return { status: 'denied', error: 'No workspace is authorized for Judge review; run_command is disabled.' }
    }
    const requested = typeof input.args.workdir === 'string' && input.args.workdir.trim() ? input.args.workdir : undefined
    const target = requested ? resolveJudgePath(roots, requested) : roots[0]
    const boundary = checkFsSearchBoundary(target, roots)
    if (!boundary.ok) return { status: 'denied', error: boundary.error }
    const result = await executeRunCommand({
      ...input,
      args: { ...input.args, command, workdir: boundary.canonicalDir },
      workingDirectory: boundary.canonicalDir,
      workingDirectories: [boundary.canonicalDir],
      approvalMode: 'full_access',
    })
    return { status: 'allowed', result }
  }
  if (!judge.roots.some((root) => typeof root === 'string' && root.trim().length > 0)) {
    return {
      status: 'denied',
      error: `No workspace is authorized for Judge review; ${input.toolName === 'read_file' ? 'file read' : 'file search'} is disabled.`,
    }
  }
  if (input.toolName === 'read_file') {
    const filePath = typeof input.args.file_path === 'string' ? input.args.file_path : ''
    if (!filePath.trim()) return { status: 'denied', error: 'file_path must be a non-empty string.' }
    const resolved = resolveJudgePath(judge.roots, filePath)
    const boundary = checkFsReadBoundary(resolved, judge.roots)
    if (!boundary.ok) return { status: 'denied', error: boundary.error }
    const offset = typeof input.args.offset === 'number' ? input.args.offset : undefined
    const limit = typeof input.args.limit === 'number' ? input.args.limit : undefined
    const result = await readHostFile(boundary.canonicalDir, offset, limit)
    return { status: 'allowed', result }
  }
  const dirPath = typeof input.args.path === 'string' ? input.args.path : ''
  const query = typeof input.args.query === 'string' ? input.args.query : ''
  if (!dirPath.trim()) return { status: 'denied', error: 'path must be a non-empty string.' }
  const resolved = resolveJudgePath(judge.roots, dirPath)
  const boundary = checkFsSearchBoundary(resolved, judge.roots)
  if (!boundary.ok) return { status: 'denied', error: boundary.error }
  const regex = typeof input.args.regex === 'boolean' ? input.args.regex : undefined
  const include = typeof input.args.include === 'string' ? input.args.include : undefined
  const result = await searchHostFiles({ dirPath: boundary.canonicalDir, pattern: query, regex, include })
  return { status: 'allowed', result }
}

export interface MainHostToolExecutorOptions {
  /** Main-owned MCP service; MCP calls execute in-process through it. */
  mcp?: { callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> }
  /** Main-host PTC bridge: the service runs the worker in-process with its admission dispatch. */
  ptc?: {
    run: (
      input: BasicChatToolExecutionInput
    ) => Promise<import('./ptc/main-ptc-host').MainPtcRunResult | import('@shared/ptc/protocol').PtcExecOutcome>
  }
  /**
   * Main-owned search-provider settings and effective blocked sites for the
   * network read tools; absent leaves web_search and parse_link unavailable.
   */
  webTools?: () => MainHostWebToolsOptions & { managedPageFetch: boolean }
  /**
   * Main-owned skills service for load_skill / install_skill; absent leaves both
   * unoffered, mirroring the renderer gate on the skills feature being available.
   */
  skills?: () => MainHostSkillsOptions
  /**
   * Main-owned session-attachment retrieval for the three attachment RAG tools;
   * absent leaves all three unoffered (the renderer's equivalent gate is the
   * session having indexed retrieval-mode attachments).
   */
  attachmentRag?: () => MainHostAttachmentRagOptions
  /**
   * Main-owned session sandbox for file delivery (`create_download`) and sandbox code
   * execution; absent leaves them unoffered, mirroring the renderer's code-execution gate
   * (an available sandbox provider inside agent mode).
   */
  sandboxCode?: () => MainHostSandboxCodeOptions
}

/**
 * Main-side sandbox file delivery the create_download tool runs against. Desktop hosts
 * always use the local sandbox, so the only host-specific piece is the artifact store.
 */
export interface MainHostSandboxCodeOptions {
  /** Copy a sandbox file to durable storage; defaults to the main sandbox artifact store. */
  persist?: (
    input: { sandboxPath: string; sessionId: string; displayName: string }
  ) => Promise<{ success: boolean; artifactPath?: string; error?: string }>
}

/** Main-side skill catalog view the skill executors run against. */
export interface MainHostSkillsOptions {
  /** The committed settings' enabled skill names, read at call time like the renderer does. */
  enabledSkillNames: () => readonly string[]
  /** Load one discovered skill by name; null when it cannot be read. */
  load: (name: string) => { body: string; skillRoot?: string; files?: string[] } | null
  /** Install a prepared skill directory staged in the session sandbox. */
  install: (
    input: { sandboxPath: string; sessionId: string; sourceInfo?: string }
  ) => Promise<{ success: boolean; skillName: string; error?: string }>
  /** Called after a successful install so the host can auto-enable the skill and drop caches. */
  onInstalled?: (skillName: string) => void
}

/**
 * Main-side session-attachment retrieval the attachment RAG tools run against.
 * The read paths are the same main-owned query functions the RAG IPC handlers expose.
 */
export interface MainHostAttachmentRagOptions {
  /** Retrieval-mode attachments the session's durable messages reference, resolved per call. */
  attachmentIds: (sessionId: string) => Promise<readonly number[]> | readonly number[]
  getAttachments: (attachmentIds: readonly number[]) => Promise<readonly unknown[]>
  query: (params: {
    attachmentIds: number[]
    query: string
    plan: SessionAttachmentQueryPlan
  }) => Promise<readonly unknown[]>
  readParents: (params: { parentIds: number[]; attachmentIds: number[] }) => Promise<readonly unknown[]>
  /** Rerank model string for the query plan, resolved as on the renderer path. */
  rerankModel?: () => string | undefined
}

async function executeAttachmentRagTool(
  input: BasicChatToolExecutionInput,
  options: MainHostToolExecutorOptions
): Promise<unknown> {
  const rag = options.attachmentRag?.()
  if (!rag) throw new Error('Session attachment retrieval is unavailable.')
  const attachmentIds = [...(await rag.attachmentIds(input.sessionId))]
  if (attachmentIds.length === 0) {
    return { error: 'No large uploaded attachments are available in this session.' }
  }
  if (input.toolName === 'list_session_attachments') return await rag.getAttachments(attachmentIds)
  if (input.toolName === 'query_session_attachment') {
    const query = typeof input.args.query === 'string' ? input.args.query : ''
    if (!query.trim()) throw new Error('query must be a non-empty string.')
    const limit = typeof input.args.limit === 'number' ? input.args.limit : undefined
    return await rag.query({
      attachmentIds,
      query,
      plan: buildSessionAttachmentQueryPlan(limit, rag.rerankModel?.()),
    })
  }
  const parentIds = Array.isArray(input.args.parentIds)
    ? input.args.parentIds.filter((id): id is number => typeof id === 'number')
    : []
  if (parentIds.length === 0) throw new Error('parentIds must be a non-empty array of numbers.')
  return await rag.readParents({ parentIds, attachmentIds })
}

async function executeCreateDownloadTool(
  input: BasicChatToolExecutionInput,
  options: MainHostToolExecutorOptions
): Promise<unknown> {
  const sandboxCode = options.sandboxCode?.()
  if (!sandboxCode) throw new Error('Sandbox file delivery is unavailable.')
  const filePath = typeof input.args.file_path === 'string' ? input.args.file_path : ''
  const displayName = typeof input.args.display_name === 'string' ? input.args.display_name : ''
  if (isUploadedFilePath(filePath)) {
    return {
      error:
        'This virtual path requires the uploaded-file read_file tool. Use a filesystem path for this operation.',
    }
  }
  // Downloads must originate inside the sandbox, so phantom-home paths always map there
  // even when the host's real home happens to be /home/user — as on the renderer path.
  const sandboxPath = remapPhantomHomePath(filePath, { linuxHost: process.platform === 'linux' })
  const sandbox = await ensureSandbox(input.sessionId, input.workingDirectories ?? [])
  if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
  const persist =
    sandboxCode.persist ??
    ((params) => persistSandboxArtifact(params.sandboxPath, params.sessionId, params.displayName))
  const persisted = await persist({ sandboxPath, sessionId: input.sessionId, displayName }).catch((error: unknown) => ({
    success: false as const,
    error: error instanceof Error ? error.message : String(error),
  }))
  if (!persisted.success || !persisted.artifactPath) {
    return {
      error:
        persisted.error ||
        'Failed to prepare file for download. Make sure the file was written inside the sandbox working directory.',
    }
  }
  return {
    downloadable: true,
    file_path: persisted.artifactPath,
    display_name: displayName,
    provider_type: 'local',
  }
}

async function executeSkillTool(input: BasicChatToolExecutionInput, options: MainHostToolExecutorOptions): Promise<unknown> {
  const skills = options.skills?.()
  if (!skills) throw new Error('Skill tools are unavailable.')
  if (input.toolName === 'load_skill') {
    const name = typeof input.args.name === 'string' ? input.args.name : ''
    if (!name.trim()) throw new Error('name must be a non-empty string.')
    if (!skills.enabledSkillNames().includes(name)) {
      return { error: `Skill "${name}" is not enabled. Check available skills in the system instructions.` }
    }
    const loaded = skills.load(name)
    if (!loaded) return { error: `Skill "${name}" not found or could not be loaded.` }
    return {
      instructions: loaded.body,
      ...(loaded.skillRoot ? { skillRoot: loaded.skillRoot } : {}),
      files: loaded.files ?? [],
    } satisfies import('@shared/skills/catalog').LoadedSkill
  }
  const sandboxPath = typeof input.args.sandboxPath === 'string' ? input.args.sandboxPath : ''
  if (!sandboxPath.trim()) throw new Error('sandboxPath must be a non-empty string.')
  const sourceInfo = typeof input.args.sourceInfo === 'string' ? input.args.sourceInfo : undefined
  // Same sandbox requirement as the renderer path (install needs the staged directory).
  const sandbox = await ensureSandbox(input.sessionId, input.workingDirectories ?? [])
  if (!sandbox.workingDirectory) return { error: sandbox.error ?? 'Sandbox setup failed' }
  // Tolerate phantom home paths (e.g. /home/user/skill) the model may emit; the installer
  // resolves relative paths against the sandbox working directory, as on the renderer path.
  const remapped = remapPhantomHomePath(sandboxPath, { linuxHost: process.platform === 'linux' })
  const result = await skills.install({ sandboxPath: remapped, sessionId: input.sessionId, ...(sourceInfo ? { sourceInfo } : {}) })
  if (!result.success) return { error: result.error || 'Installation failed.' }
  skills.onInstalled?.(result.skillName)
  return {
    success: true,
    skillName: result.skillName,
    message: `Skill "${result.skillName}" installed and enabled. You can now use load_skill("${result.skillName}") to load it.`,
  }
}

/** Real main-host executors behind the pass 2 `executeTool` seam; no preload IPC. */
export async function executeMainHostTool(
  input: BasicChatToolExecutionInput,
  options: MainHostToolExecutorOptions = {}
): Promise<unknown> {
  if (isMcpToolName(input.toolName)) {
    if (!options.mcp) throw new Error('MCP tool execution is unavailable.')
    return await options.mcp.callTool(input.toolName, input.args)
  }
  if (input.toolName === 'web_search' || input.toolName === 'parse_link') {
    const webTools = options.webTools?.()
    if (!webTools) throw new Error('Web tools are unavailable.')
    const query = typeof input.args.query === 'string' ? input.args.query : ''
    if (input.toolName === 'web_search') {
      if (!query.trim()) throw new Error('query must be a non-empty string.')
      return await executeMainHostWebSearch({ query }, webTools)
    }
    const url = typeof input.args.url === 'string' ? input.args.url : ''
    if (!url.trim()) throw new Error('url must be a non-empty string.')
    const maxLength = typeof input.args.maxLength === 'number' ? input.args.maxLength : undefined
    return await executeMainHostParseLink({ url, ...(maxLength !== undefined ? { maxLength } : {}) }, webTools)
  }
  if (input.toolName === 'run_command') return await executeRunCommand(input)
  if (input.toolName === 'create_download') return await executeCreateDownloadTool(input, options)
  if ((MAIN_HOST_ATTACHMENT_RAG_TOOLS as readonly string[]).includes(input.toolName)) {
    return await executeAttachmentRagTool(input, options)
  }
  if (input.toolName === 'load_skill' || input.toolName === 'install_skill') {
    return await executeSkillTool(input, options)
  }
  if (input.toolName === 'run_program') {
    if (!options.ptc) throw new Error('Programmatic tool calling is unavailable.')
    const code = typeof input.args.code === 'string' ? input.args.code : ''
    if (!code.trim()) throw new Error('code must be a non-empty string')
    return await options.ptc.run(input)
  }
  return await executeFileTool(input)
}

export function mainHostResolveCommandRetry(input: {
  sessionId: string
  command: string
  cwd: string
  shell: 'bash' | 'powershell'
}) {
  return resolveFailedCommandRetry({
    sessionId: input.sessionId,
    command: input.command,
    cwd: input.cwd,
    shell: input.shell,
  })
}

export function mainHostCheckFileVersion(input: {
  filePath: string
  workingDirectory: string
  version: string
}): Promise<boolean> {
  return mainHostFileVersionMatches(input)
}

