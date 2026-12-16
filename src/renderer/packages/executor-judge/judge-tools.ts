/**
 * Executor-Judge Phase 1: read-only Judge toolset (renderer wiring).
 *
 * The read-only proxy, denial stubs and contract text live in the host-safe
 * shared module; this file wires the renderer PTC runtime to them.
 */

import type { ToolSet } from 'ai'
import { buildProgrammaticToolCallingTool } from '@/packages/model-calls/toolsets/programmatic-tool-calling'
import type { ProgrammaticToolCallingContext } from '@/packages/model-calls/toolsets/programmatic-tool-calling'
import {
  buildJudgeBridgeTools,
  buildJudgeRunProgramDescription,
  buildUnavailableJudgeTool,
  JUDGE_PTC_TOOL_NAME,
  wrapReadOnlyTool,
  type JudgeRunCommandPolicyDecision,
  type JudgeToolContractOptions,
  type JudgeToolsetOptions,
} from '@shared/executor-judge/judge-tools'

export {
  buildJudgeBridgeTools,
  buildUnavailableJudgeTool,
  JUDGE_PTC_TOOL_NAME,
  wrapReadOnlyTool,
  type JudgeRunCommandPolicyDecision,
  type JudgeToolsetOptions,
}

export interface JudgeToolsetOptionsRenderer extends JudgeToolsetOptions {
  /** PTC runtime wiring (exec/attach/bridge channels), without the inner tools. */
  context: Omit<ProgrammaticToolCallingContext, 'tools'>
}

export interface JudgeToolset {
  tools: ToolSet
  description: string
}

export function buildJudgeToolset(options: JudgeToolsetOptionsRenderer): JudgeToolset {
  const { context, tools: sourceTools } = options
  const wrapped = buildJudgeBridgeTools(sourceTools, options.classifyRunCommand)
  const provided = {
    read_file: !!sourceTools.read_file?.execute,
    search_files: !!sourceTools.search_files?.execute,
    run_command: !!sourceTools.run_command?.execute,
  }
  const ptc = buildProgrammaticToolCallingTool({
    ...context,
    tools: wrapped,
  })
  const contractOptions: JudgeToolContractOptions = {
    provided,
    ...(options.workspaceRoots ? { workspaceRoots: options.workspaceRoots } : {}),
  }
  const contract = buildJudgeRunProgramDescription(contractOptions)
  return {
    tools: { [JUDGE_PTC_TOOL_NAME]: { ...ptc.tool, description: contract } as ToolSet[string] },
    description: contract,
  }
}
