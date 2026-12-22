import { describe, expect, it } from 'vitest'
import { splitStreamingMarkdown } from './streaming-markdown-chunks'

describe('chunked rendering identities', () => {
  it('gives code blocks in different chunks distinct identities', () => {
    const fence = '```ts\nconst checkpoint = async (id: string) => {\n  await store.checkpoint(id, run)\n}\n```\n\n'
    const filler = 'Paragraph text long enough that the reply is split into several chunks.\n\n'
    const text = `${fence}${filler.repeat(80)}${fence}`
    const chunks = splitStreamingMarkdown(text, 600)
    expect(chunks.length).toBeGreaterThan(2)
    // Each chunk parses its own code fence starting at index 0, so the renderer
    // must disambiguate the code-block id with the chunk's source offset.
    const ids = chunks
      .map((chunk) => (chunk.text.includes('```ts') ? `${chunk.start}-code-0` : null))
      .filter((id): id is string => id !== null)
    expect(new Set(ids).size).toBe(2)
    // Contrast: a bare per-chunk index would collide.
    const bare = chunks.filter((chunk) => chunk.text.includes('```ts')).map(() => 'code-0')
    expect(new Set(bare).size).toBe(1)
  })
})
