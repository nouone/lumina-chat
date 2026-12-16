import type { JSONSchema7 } from '@ai-sdk/provider'
import { validatedToolSchema } from './validated-tool-schema'
import type { ToolSet } from 'ai'

// The web_search tool definition shared between the renderer
// (packages/model-calls/toolsets/web-search.ts) and the native app. Only the
// executor differs per platform; description, schema, and result shape must
// stay identical so the model behaves the same everywhere.

type ToolJsonSchema = JSONSchema7 & Record<string, unknown>

export interface WebSearchToolResult {
  searchResults: Array<{ title: string; snippet: string; link: string }>
}

export interface ParseLinkToolResult {
  url: string
  title: string
  content: string
  originalLength: number
  truncated: boolean
}

export const DEFAULT_PARSE_LINK_MAX_CHARS = 12_000
export const PARSE_LINK_MIN_CHARS = 500
export const PARSE_LINK_MAX_CHARS = 50_000

export const WEB_SEARCH_TOOL_DESCRIPTION =
  'Search the web for information. Use it when fresh, real-time, or source-specific data would improve the answer (current events, recent releases, live data, facts you are unsure about). For questions you can answer confidently from your own knowledge, answer directly instead. Use short, concise queries (English preferred).'

export const webSearchInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'the search query' },
  },
  required: ['query'],
  additionalProperties: false,
}

export const PARSE_LINK_TOOL_DESCRIPTION =
  'Parses the readable content of a web page. Use this when you need detailed information from a specific URL — typically one the user shared or that was returned by a prior search.'

export const parseLinkInputSchema: ToolJsonSchema = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      format: 'uri',
      description: 'The URL to parse. Always include the schema, e.g. https://example.com',
    },
    maxLength: {
      type: 'integer',
      minimum: PARSE_LINK_MIN_CHARS,
      maximum: PARSE_LINK_MAX_CHARS,
      description: 'Optional maximum number of characters to return from the parsed content.',
    },
  },
  required: ['url'],
  additionalProperties: false,
}

/** Clamps and truncates parsed page content into the model-facing parse_link result. */
export function buildParseLinkResult(params: {
  url: string
  title: string
  content: string
  maxLength: number
}): ParseLinkToolResult {
  const content = params.content.trim()
  const truncatedContent = content.slice(0, params.maxLength)
  return {
    url: params.url,
    title: params.title,
    content: truncatedContent,
    originalLength: content.length,
    truncated: content.length > truncatedContent.length,
  }
}

function formatWebSearchOutput(output: unknown): string {
  if (!output || typeof output !== 'object' || !('searchResults' in output)) {
    return JSON.stringify(output) ?? String(output)
  }
  const searchResults = (output as WebSearchToolResult).searchResults
  if (!Array.isArray(searchResults) || searchResults.length === 0) return 'No search results found.'
  return searchResults
    .map((result, index) => {
      const parts = [`Result ${index + 1}`, `Title: ${result.title}`]
      if (result.link) parts.push(`URL: ${result.link}`)
      if (result.snippet) parts.push(`Snippet:\n${result.snippet}`)
      return parts.join('\n')
    })
    .join('\n\n')
}

function toWebSearchModelOutput({ output }: { output: unknown }): { type: 'text'; value: string } {
  return {
    type: 'text',
    value: formatWebSearchOutput(output),
  }
}

export function createWebSearchTool(
  executor: (query: string, abortSignal?: AbortSignal) => Promise<WebSearchToolResult>
): ToolSet[string] {
  return {
    description: WEB_SEARCH_TOOL_DESCRIPTION,
    inputSchema: validatedToolSchema(webSearchInputSchema),
    execute: async (input, { abortSignal }) => {
      const searchInput = input as { query: string }
      return await executor(searchInput.query, abortSignal)
    },
    toModelOutput: toWebSearchModelOutput,
  }
}
