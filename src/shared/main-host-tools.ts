/**
 * Host-safe tool contract for the Slice 7f main-host tool boundary: the
 * filesystem tools and `run_command`. Main and the renderer describe the same
 * schemas and descriptions from this module so the two toolsets cannot drift.
 */
import type { JSONSchema7 } from '@ai-sdk/provider'
import { commandOutputFilterSchema } from './command-output-filter'
import {
  CREATE_DOWNLOAD_TOOL_DESCRIPTION,
  CREATE_DOWNLOAD_TOOL_NAME,
  createDownloadInputSchema,
} from './tools/create-download'
import { RUN_PROGRAM_INPUT_SCHEMA, RUN_PROGRAM_TOOL_DESCRIPTION } from './ptc/contract'
import {
  INSTALL_SKILL_TOOL_DESCRIPTION,
  LOAD_SKILL_TOOL_DESCRIPTION,
  installSkillInputSchema,
  loadSkillInputSchema,
} from './skills/skill-tools'
import {
  LIST_SESSION_ATTACHMENTS_TOOL_DESCRIPTION,
  QUERY_SESSION_ATTACHMENT_TOOL_DESCRIPTION,
  READ_SESSION_ATTACHMENT_PARENTS_TOOL_DESCRIPTION,
  listSessionAttachmentsInputSchema,
  querySessionAttachmentInputSchema,
  readSessionAttachmentParentsInputSchema,
} from './session-attachment-rag/attachment-rag-tools'
import type { RunCommandShell } from './types/command-execution'
import { readFileSchema } from './uploaded-file-tools'
import {
  PARSE_LINK_TOOL_DESCRIPTION,
  WEB_SEARCH_TOOL_DESCRIPTION,
  parseLinkInputSchema,
  webSearchInputSchema,
} from './web-search-tool'

export const RUN_COMMAND_MAX_TIMEOUT_MS = 120_000
export const RUN_COMMAND_MAX_JUSTIFICATION_LENGTH = 1_000
/** Model-facing result when the run's Stop aborts an in-flight tool. */
export const USER_CANCELED_ERROR = 'Canceled by user'

export const MAIN_HOST_FILE_READ_TOOLS = ['read_file', 'list_files', 'search_files'] as const
export const MAIN_HOST_FILE_WRITE_TOOLS = ['write_file', 'edit_file'] as const
/** Network reads offered to a work-mode run; they taint the run like any other read. */
export const MAIN_HOST_NETWORK_READ_TOOLS = ['web_search', 'parse_link'] as const
/** Skill instructions are read from disk; loading taints the run like any other read. */
export const MAIN_HOST_SKILL_READ_TOOLS = ['load_skill'] as const
/** Skill tools offered only when main owns the skills service (the renderer's skill gate). */
export const MAIN_HOST_SKILL_TOOLS = ['load_skill', 'install_skill'] as const
/** Attachment retrieval text comes from the session's uploaded documents; all three taint like a read. */
export const MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS = [
  'list_session_attachments',
  'query_session_attachment',
  'read_session_attachment_parents',
] as const
/**
 * Session-attachment retrieval tools. Offered only when main owns the RAG service and the
 * session references retrieval-mode attachments — the same gate the renderer applies.
 */
export const MAIN_HOST_ATTACHMENT_RAG_TOOLS = MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS
/**
 * File delivery. Offered only when main owns the session sandbox, the renderer's
 * code-execution gate; a durable write, so it never taints the run.
 */
export const MAIN_HOST_DOWNLOAD_TOOLS = [CREATE_DOWNLOAD_TOOL_NAME] as const

export const MAIN_HOST_TOOL_NAMES = [
  'read_file',
  'list_files',
  'search_files',
  'write_file',
  'edit_file',
  'run_command',
  'run_program',
  'web_search',
  'parse_link',
  'load_skill',
  'install_skill',
  ...MAIN_HOST_ATTACHMENT_RAG_TOOLS,
  ...MAIN_HOST_DOWNLOAD_TOOLS,
] as const

export type MainHostToolName = (typeof MAIN_HOST_TOOL_NAMES)[number]

/** Normalized main-host MCP tool names (`mcp__<server>__<tool>`); they carry no action class. */
export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith('mcp__')
}

export type MainHostFileWriteToolName = (typeof MAIN_HOST_FILE_WRITE_TOOLS)[number]

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export function runCommandShell(platform: string): RunCommandShell {
  return platform === 'win32' ? 'powershell' : 'bash'
}

/** The renderer's edit-argument normalization: legacy old_text/new_text becomes edits[]. */
export function normalizeEditArguments(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const input = value as Record<string, unknown>
  if (input.edits !== undefined || typeof input.old_text !== 'string' || typeof input.new_text !== 'string')
    return value
  const { old_text, new_text, ...rest } = input
  return { ...rest, edits: [{ old_text, new_text }] }
}

export const editFileInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    file_path: {
      type: 'string',
      description: 'File path to edit',
    },
    edits: {
      type: 'array',
      minItems: 1,
      description: 'Exact search-and-replace edits, applied atomically in order',
      items: {
        type: 'object',
        properties: {
          old_text: {
            type: 'string',
            description: 'Exact text to replace; must be unique within the current file content',
          },
          new_text: {
            type: 'string',
            description: 'Replacement text',
          },
        },
        required: ['old_text', 'new_text'],
        additionalProperties: false,
      },
    },
  },
  required: ['file_path', 'edits'],
  additionalProperties: false,
}

export const listFilesInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Directory path to list',
    },
  },
  required: ['path'],
  additionalProperties: false,
}

export const searchFilesInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Directory path to search',
    },
    query: {
      type: 'string',
      description: 'Text or pattern to search for',
    },
    regex: {
      type: 'boolean',
      description:
        'Treat query as a ripgrep/Rust regular expression instead of literal text. Defaults to false; look-around and backreferences are unsupported.',
    },
    include: {
      type: 'string',
      description: 'Optional file name filter, for example "*.ts"',
    },
  },
  required: ['path', 'query'],
  additionalProperties: false,
}

export const writeFileInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    file_path: {
      type: 'string',
      description: 'File path to write',
    },
    content: {
      type: 'string',
      description: 'Full file content',
    },
  },
  required: ['file_path', 'content'],
  additionalProperties: false,
}

export const LIST_FILES_DESCRIPTION = 'List files in a directory.'
export const SEARCH_FILES_DESCRIPTION =
  'Search file contents. The query is literal unless regex=true. ' +
  'Heavy directories (node_modules, .git, build output) are skipped and results are capped.'
export const WRITE_FILE_DESCRIPTION = 'Write a file with the full content.'
export const EDIT_FILE_DESCRIPTION =
  'Edit a file with exact search-and-replace edits. Always pass edits[], even for a single replacement. Each old_text must be unique when it is applied.'

export function readFileToolDescription(chunkReader: string): string {
  return (
    'Read a file in the sandbox working directory, or an absolute user filesystem path when explicitly provided. ' +
    'For documents (PDF, DOCX, etc.), read <PARSED_SANDBOX_PATH> instead of the binary. ' +
    'For whole-document tasks, read sequentially with offset and limit; retrieval hits do not establish full coverage. ' +
    `Lowering limit cannot recover shortened lines; read them in character chunks with ${chunkReader}.`
  )
}

export function runCommandToolDescription(options: {
  shell: RunCommandShell
  fullAccess: boolean
  sandboxAvailable: boolean
}): string {
  const { shell, fullAccess, sandboxAvailable } = options
  return (
    `Run a ${shell} command in the current project. ` +
    (fullAccess
      ? 'This session has Full Access, so commands run directly on the host without an approval step.'
      : sandboxAvailable
        ? 'Commands run in the sandbox first; an exact failed call can request a one-time host retry.'
        : 'No OS command sandbox is available in this session, so host execution follows the session approval policy.') +
    ' Optional output_filter keeps only the lines matching literal patterns, with surrounding context, before inline truncation. ' +
    'For multi-command work (investigation, batch operations, verification), prefer a single run_program program when available.'
  )
}

export function runCommandInputSchema(options: {
  shell: RunCommandShell
  maxTimeoutMs: number
  hostRetryAvailable: boolean
}): ToolJsonSchema {
  const { shell, maxTimeoutMs, hostRetryAvailable } = options
  return {
    type: 'object',
    properties: {
      command: { type: 'string', description: `The ${shell} command to execute.` },
      workdir: {
        type: 'string',
        description:
          'Command working directory. Defaults to the first user-granted workdir, then the sandbox directory.',
      },
      shell: { type: 'string', enum: [shell], description: `Must be ${shell} on this platform.` },
      timeout: { type: 'number', description: `Timeout in milliseconds, capped at ${maxTimeoutMs}.` },
      output_filter: commandOutputFilterSchema(),
      ...(hostRetryAvailable
        ? {
            sandbox_permissions: {
              type: 'string' as const,
              enum: ['danger-full-access'],
              description:
                'Request a one-time host retry of an exact failed sandbox command. Valid only with justification.',
            },
            justification: {
              type: 'string' as const,
              maxLength: RUN_COMMAND_MAX_JUSTIFICATION_LENGTH,
              description: 'One sentence explaining why this exact failed command needs host access.',
            },
          }
        : {}),
    },
    required: ['command'],
    additionalProperties: false,
  }
}

export interface MainHostToolDefinition {
  name: MainHostToolName
  description: string
  inputSchema: ToolJsonSchema
  normalize?: (value: unknown) => unknown
}

/**
 * The model-facing tool contract for a main-host work-mode run. The optional
 * context mirrors the renderer's per-session options without exposing any
 * approval or directory data from a renderer.
 */
export function mainHostToolDefinitions(options: {
  platform: string
  fullAccess: boolean
  sandboxAvailable: boolean
}): MainHostToolDefinition[] {
  const shell = runCommandShell(options.platform)
  const hostRetryAvailable = options.sandboxAvailable && !options.fullAccess
  return [
    {
      name: 'read_file',
      description: readFileToolDescription('a Node.js script run through run_command'),
      inputSchema: readFileSchema as ToolJsonSchema,
    },
    { name: 'list_files', description: LIST_FILES_DESCRIPTION, inputSchema: listFilesInputSchema },
    { name: 'search_files', description: SEARCH_FILES_DESCRIPTION, inputSchema: searchFilesInputSchema },
    { name: 'write_file', description: WRITE_FILE_DESCRIPTION, inputSchema: writeFileInputSchema },
    {
      name: 'edit_file',
      description: EDIT_FILE_DESCRIPTION,
      inputSchema: editFileInputSchema,
      normalize: normalizeEditArguments,
    },
    {
      name: 'run_command',
      description: runCommandToolDescription({
        shell,
        fullAccess: options.fullAccess,
        sandboxAvailable: options.sandboxAvailable,
      }),
      inputSchema: runCommandInputSchema({
        shell,
        maxTimeoutMs: RUN_COMMAND_MAX_TIMEOUT_MS,
        hostRetryAvailable,
      }),
    },
    {
      name: 'run_program',
      description: RUN_PROGRAM_TOOL_DESCRIPTION,
      inputSchema: RUN_PROGRAM_INPUT_SCHEMA,
    },
    {
      name: 'web_search',
      description: WEB_SEARCH_TOOL_DESCRIPTION,
      inputSchema: webSearchInputSchema,
    },
    {
      name: 'parse_link',
      description: PARSE_LINK_TOOL_DESCRIPTION,
      inputSchema: parseLinkInputSchema,
    },
    {
      name: 'load_skill',
      description: LOAD_SKILL_TOOL_DESCRIPTION,
      inputSchema: loadSkillInputSchema,
    },
    {
      name: 'install_skill',
      description: INSTALL_SKILL_TOOL_DESCRIPTION,
      inputSchema: installSkillInputSchema,
    },
    {
      name: 'list_session_attachments',
      description: LIST_SESSION_ATTACHMENTS_TOOL_DESCRIPTION,
      inputSchema: listSessionAttachmentsInputSchema,
    },
    {
      name: 'query_session_attachment',
      description: QUERY_SESSION_ATTACHMENT_TOOL_DESCRIPTION,
      inputSchema: querySessionAttachmentInputSchema,
    },
    {
      name: 'read_session_attachment_parents',
      description: READ_SESSION_ATTACHMENT_PARENTS_TOOL_DESCRIPTION,
      inputSchema: readSessionAttachmentParentsInputSchema,
    },
    {
      name: CREATE_DOWNLOAD_TOOL_NAME,
      description: CREATE_DOWNLOAD_TOOL_DESCRIPTION,
      inputSchema: createDownloadInputSchema,
    },
  ]
}
