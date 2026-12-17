import type { JSONSchema7 } from '@ai-sdk/provider'
import type { SessionAttachmentQueryPlan } from '../types'

// The session-attachment RAG tool definitions shared between the renderer toolset
// (packages/model-calls/toolsets/session-attachment-rag.ts) and the main-host
// work-mode toolset. Only the executor differs per host; description, schema and
// model-facing result text must stay identical.

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export const LIST_SESSION_ATTACHMENTS_TOOL_DESCRIPTION =
  'List large uploaded attachments in the current session and show their readiness status.'

export const listSessionAttachmentsInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

export const QUERY_SESSION_ATTACHMENT_TOOL_DESCRIPTION =
  'Search across ready large uploaded attachments with a semantic query.'

export const querySessionAttachmentInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'A semantic query rewritten from the user request',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 12,
      default: 8,
    },
  },
  required: ['query'],
  additionalProperties: false,
}

export const READ_SESSION_ATTACHMENT_PARENTS_TOOL_DESCRIPTION =
  'Read parent blocks for search hits from large uploaded attachments.'

export const readSessionAttachmentParentsInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    parentIds: {
      type: 'array',
      items: { type: 'number' },
      description: 'Parent block IDs returned by query_session_attachment',
    },
  },
  required: ['parentIds'],
  additionalProperties: false,
}

/**
 * The query plan both hosts build for `query_session_attachment`: identical recall/final
 * limits and rerank wiring; only the resolved rerank model string differs per host.
 */
export function buildSessionAttachmentQueryPlan(
  limit: number | undefined,
  rerankModel: string | undefined
): SessionAttachmentQueryPlan {
  return {
    recallTopK: 20,
    finalTopK: Math.max(1, Math.min(limit ?? 8, 12)),
    rerank: {
      enabled: !!rerankModel,
      model: rerankModel,
    },
  }
}

/**
 * The renderer's gate: retrieval-mode attachments referenced by the session's
 * messages, excluding blocked ones. Shared so both hosts offer the tools on the
 * exact same condition.
 */
export function sessionRetrievalAttachmentIds(
  messages: ReadonlyArray<{
    files?: ReadonlyArray<Record<string, unknown>> | undefined
    compactedFiles?: ReadonlyArray<Record<string, unknown>> | undefined
  }>
): number[] {
  return Array.from(
    new Set(
      messages.flatMap((message) =>
        [...(message.files ?? []), ...(message.compactedFiles ?? [])]
          .filter(
            (file) =>
              file.ragMode === 'session-retrieval' &&
              file.sessionAttachmentAvailability !== 'blocked' &&
              typeof file.sessionAttachmentId === 'number'
          )
          .map((file) => file.sessionAttachmentId as number)
      )
    )
  )
}
