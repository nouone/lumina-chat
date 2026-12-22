import type { ToolSet } from 'ai'
import { createKnowledgeBaseToolSet, type KnowledgeBaseToolPort } from '@shared/tools/knowledge-base-toolset'
import platform from '@/platform'

export type {
  KnowledgeBaseListOutput,
  KnowledgeBaseReadOutput,
  KnowledgeBaseSearchOutput,
} from '@shared/tools/knowledge-base-toolset'

/** The renderer's knowledge-base tool: the shared toolset over the IPC controller. */
export async function getToolSet(knowledgeBaseId: number, knowledgeBaseName: string): Promise<{ tools: ToolSet }> {
  return createKnowledgeBaseToolSet(
    platform.getKnowledgeBaseController() as unknown as KnowledgeBaseToolPort,
    knowledgeBaseId,
    knowledgeBaseName
  )
}
