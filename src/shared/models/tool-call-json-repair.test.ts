import type { LanguageModelV4ToolCall } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'
import { repairToolCallJson, repairToolCallJsonInput, resolveDottedToolName } from './tool-call-json-repair'

function toolCall(input: string): LanguageModelV4ToolCall {
  return {
    type: 'tool-call',
    toolCallId: 'tc1',
    toolName: 'code_execution',
    input,
  }
}

describe('repairToolCallJsonInput', () => {
  it('repairs partial JSON input without mutating the original tool call', async () => {
    const original = toolCall('{"code":"console.log(1)",')
    const repaired = await repairToolCallJsonInput(original)

    expect(original.input).toBe('{"code":"console.log(1)",')
    expect(repaired).toMatchObject({
      toolCallId: 'tc1',
      toolName: 'code_execution',
      input: '{"code":"console.log(1)"}',
    })
  })

  it('repairs JSON wrapped in a markdown code fence', async () => {
    const repaired = await repairToolCallJsonInput(toolCall('```json\n{"code":"console.log(1)",}\n```'))

    expect(repaired?.input).toBe('{"code":"console.log(1)"}')
  })

  it('extracts JSON object from surrounding text', async () => {
    const repaired = await repairToolCallJsonInput(toolCall('Use this: {"code":"console.log(1)"} thanks'))

    expect(repaired?.input).toBe('{"code":"console.log(1)"}')
  })

  it('returns null when the input cannot be repaired into an object', async () => {
    await expect(repairToolCallJsonInput(toolCall('not json'))).resolves.toBeNull()
  })
})

describe('dotted tool names', () => {
  const names = ['web_search', 'parse_link', 'scheduled_tasks']

  it('maps namespace.tool and tool.tool to the real tool, and tool.action to tool + action', () => {
    expect(resolveDottedToolName('web_search.web_search', names)).toEqual({ name: 'web_search' })
    expect(resolveDottedToolName('functions.web_search', names)).toEqual({ name: 'web_search' })
    expect(resolveDottedToolName('scheduled_tasks.create', names)).toEqual({ name: 'scheduled_tasks', action: 'create' })
    expect(resolveDottedToolName('web_search', names)).toBeUndefined()
    expect(resolveDottedToolName('nope.nothing', names)).toBeUndefined()
  })

  it('repairs the call so the SDK can run it', async () => {
    const tools = Object.fromEntries(names.map((n) => [n, {}])) as never
    const call = (toolName: string, input: string): LanguageModelV4ToolCall => ({ type: 'tool-call', toolCallId: 't', toolName, input })
    const search = await repairToolCallJson({ toolCall: call('web_search.web_search', '{"query":"ai"}'), tools } as never)
    expect(search).toMatchObject({ toolName: 'web_search', input: '{"query":"ai"}' })
    const create = await repairToolCallJson({ toolCall: call('scheduled_tasks.create', '{"name":"AI news"}'), tools } as never)
    expect(create).toMatchObject({ toolName: 'scheduled_tasks' })
    expect(JSON.parse(create!.input)).toEqual({ name: 'AI news', action: 'create' })
    expect(await repairToolCallJson({ toolCall: call('nope.nothing', '{}'), tools } as never)).toBeNull()
  })
})
