import type { LanguageModelV4ToolCall } from '@ai-sdk/provider'
import { parsePartialJson, type ToolCallRepairFunction, type ToolSet } from 'ai'

function stripCodeFence(input: string): string {
  const trimmed = input.trim()
  const match = trimmed.match(/^```(?:json|javascript|js)?\s*([\s\S]*?)\s*```$/i)
  return match ? match[1].trim() : trimmed
}

function extractJsonObject(input: string): string | undefined {
  const start = input.indexOf('{')
  const end = input.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return undefined
  return input.slice(start, end + 1).trim()
}

function removeTrailingCommas(input: string): string {
  return input.replace(/,\s*([}\]])/g, '$1')
}

function buildRepairCandidates(input: string): string[] {
  const candidates = [input.trim(), stripCodeFence(input), removeTrailingCommas(stripCodeFence(input))]
  const extracted = extractJsonObject(stripCodeFence(input))
  if (extracted) {
    candidates.push(extracted, removeTrailingCommas(extracted))
  }
  return Array.from(new Set(candidates.filter(Boolean)))
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function repairToolCallJsonInput(
  toolCall: LanguageModelV4ToolCall
): Promise<LanguageModelV4ToolCall | null> {
  for (const candidate of buildRepairCandidates(toolCall.input)) {
    const result = await parsePartialJson(candidate)
    if ((result.state === 'successful-parse' || result.state === 'repaired-parse') && isJsonObject(result.value)) {
      return {
        ...toolCall,
        input: JSON.stringify(result.value),
      }
    }
  }
  return null
}

/**
 * Some models address tools as `namespace.tool` or `tool.action` (e.g. `functions.web_search`,
 * `web_search.web_search`, `scheduled_tasks.create`). Map such a name back to a real tool; when
 * the real tool is the first segment, the rest is passed as its `action` if the call has none.
 */
export function resolveDottedToolName(name: string, toolNames: string[]): { name: string; action?: string } | undefined {
  if (toolNames.includes(name) || !name.includes('.')) return undefined
  const parts = name.split('.').filter(Boolean)
  const last = parts[parts.length - 1]
  if (last && toolNames.includes(last)) return { name: last }
  const first = parts[0]
  if (first && toolNames.includes(first) && parts.length === 2) return { name: first, action: parts[1] }
  return undefined
}

export const repairToolCallJson: ToolCallRepairFunction<ToolSet> = async ({ toolCall, tools }) => {
  let call = toolCall
  if (!tools[call.toolName]) {
    const resolved = resolveDottedToolName(call.toolName, Object.keys(tools))
    if (!resolved) return null
    let input = call.input
    if (resolved.action) {
      const parsed = (await repairToolCallJsonInput(call))?.input ?? call.input
      try {
        const value = JSON.parse(parsed || '{}')
        if (isJsonObject(value) && value.action === undefined) input = JSON.stringify({ ...value, action: resolved.action })
      } catch {
        // leave the input as sent; the SDK validates it again
      }
    }
    call = { ...call, toolName: resolved.name, input }
  }
  const repaired = await repairToolCallJsonInput(call)
  if (repaired && repaired.input !== call.input) return repaired
  // The SDK validates this candidate again before execution, including after JSON syntax repair.
  return call === toolCall ? null : call
}
