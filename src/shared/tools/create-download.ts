import type { JSONSchema7 } from '@ai-sdk/provider'

// The create_download tool definition shared between the renderer code-execution toolset
// (packages/model-calls/toolsets/code-execution.ts) and the main-host work-mode toolset.
// Only the executor differs per host; name, description and schema must stay identical so
// the model behaves the same everywhere.

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export const CREATE_DOWNLOAD_TOOL_NAME = 'create_download'

export const CREATE_DOWNLOAD_TOOL_DESCRIPTION =
  'Deliver a sandbox file to the user: copies it to durable storage and shows a download card in the chat. ' +
  'This is the only way to deliver a file. The file must be in the working directory (relative paths) or, on ' +
  'macOS/Linux, a sandbox-writable temp dir such as /tmp. On error, write the file inside the sandbox and try again. ' +
  'Never present sandbox paths as download links in your reply.'

export const createDownloadInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    file_path: {
      type: 'string',
      description: 'Relative path in the working directory, or a sandbox-writable temp dir such as /tmp',
    },
    display_name: {
      type: 'string',
      description: 'Display name for the download button',
    },
  },
  required: ['file_path', 'display_name'],
  additionalProperties: false,
}
