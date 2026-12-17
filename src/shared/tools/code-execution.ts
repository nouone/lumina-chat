import type { JSONSchema7 } from '@ai-sdk/provider'
import { commandOutputFilterSchema } from '../command-output-filter'

// The code_execution tool definition shared between the renderer code-execution toolset
// (packages/model-calls/toolsets/code-execution.ts) and the main-host work-mode toolset.
// Only the executor differs per host; name, description and schema must stay identical so
// the model behaves the same everywhere.

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export const CODE_EXECUTION_TOOL_NAME = 'code_execution'

export const CODE_EXECUTION_TOOL_DESCRIPTION =
  'Run short Node.js, PowerShell (Windows), or Bash code in a sandbox for lightweight file processing, data analysis, ' +
  'calculations, simple HTML/SVG/Canvas chart generation, and file conversion. Prefer Node.js built-ins ' +
  'and shell tools. Avoid installing packages or creating projects unless the user explicitly asks for ' +
  'that and the task cannot be completed with the available runtime. To create or modify files, prefer ' +
  'the write_file/edit_file tools rather than writing through code here. Use relative paths (they resolve ' +
  'to the working directory); do not use /home/user. Generated files can be made downloadable via create_download. ' +
  'Optional output_filter keeps only the lines matching literal patterns, with surrounding context, before inline truncation.'

export const codeExecutionInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      description: 'The code to execute',
    },
    language: {
      type: 'string',
      enum: ['node', 'powershell', 'bash'],
      default: 'node',
      description:
        'Execution language. Prefer Node.js for cross-platform processing, PowerShell for native Windows commands, and Bash for POSIX-specific scripts.',
    },
    timeout: {
      type: 'number',
      description: 'Timeout in ms (default: 120000)',
    },
    output_filter: commandOutputFilterSchema(),
  },
  required: ['code'],
  additionalProperties: false,
}
