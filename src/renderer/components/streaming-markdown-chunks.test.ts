import { describe, expect, it } from 'vitest'
import { splitStreamingMarkdown, streamingMarkdownSplits } from './streaming-markdown-chunks'

const join = (chunks: { text: string }[]) => chunks.map((chunk) => chunk.text).join('')

describe('streaming Markdown chunk boundaries', () => {
  it('never cuts inside a fenced code block', () => {
    const text = 'intro\n\n```ts\nconst a = 1\n\nconst b = 2\n\nconst c = 3\n```\n\noutro\n\n'
    for (const split of streamingMarkdownSplits(text)) {
      const before = text.slice(0, split)
      const fences = before.match(/```/g)?.length ?? 0
      expect(fences % 2).toBe(0)
    }
  })

  it('never cuts inside dollar math', () => {
    const text = 'start\n\n$$\na = b$ $\n\nc = d\n$$\n\nend\n\n'
    for (const split of streamingMarkdownSplits(text)) {
      const before = text.slice(0, split)
      expect((before.match(/\$\$/g)?.length ?? 0) % 2).toBe(0)
    }
  })

  it('does not restart an ordered list across a boundary', () => {
    const text = '1. one\n\n2. two\n\n3. three\n\n4. four\n\n'
    expect(streamingMarkdownSplits(text)).toEqual([])
  })

  it('cuts between a list and a following paragraph', () => {
    const text = '1. one\n\n2. two\n\nafter the list\n\n'
    const splits = streamingMarkdownSplits(text)
    expect(splits).toHaveLength(1)
    expect(text.slice(splits[0])).toBe('after the list\n\n')
  })

  it('keeps a heading with the paragraph that follows it', () => {
    const text = '## Section\n\nBody under the heading.\n\nNext block.\n\n'
    const splits = streamingMarkdownSplits(text)
    expect(text.slice(splits[0])).toBe('Next block.\n\n')
  })

  it('keeps a reply under the limit in one chunk', () => {
    const text = 'a\n\n'.repeat(10)
    expect(splitStreamingMarkdown(text)).toEqual([{ start: 0, text }])
  })

  it('chunks a long reply at safe boundaries and preserves every character', () => {
    const block = 'Paragraph text that is long enough to matter in this test.\n\n'
    const text = block.repeat(400)
    const chunks = splitStreamingMarkdown(text, 600)
    expect(chunks.length).toBeGreaterThan(1)
    expect(join(chunks)).toBe(text)
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(600)
      expect((chunk.text.match(/```/g)?.length ?? 0) % 2).toBe(0)
    }
    expect(chunks.map((chunk) => chunk.start)).toEqual(
      chunks.map((chunk, index) => (index === 0 ? 0 : chunks.slice(0, index).reduce((sum, c) => sum + c.text.length, 0)))
    )
  })

  it('keeps finished chunk boundaries fixed as more text streams in', () => {
    const block = 'Paragraph text that is long enough to matter in this test.\n\n'
    const text = block.repeat(400)
    const before = splitStreamingMarkdown(text, 600)
    const after = splitStreamingMarkdown(text + block.slice(0, 20), 600)
    // Every chunk except the live tail must keep its exact identity and text.
    for (let index = 0; index < before.length - 1; index++) {
      expect(after[index].start).toBe(before[index].start)
      expect(after[index].text).toBe(before[index].text)
    }
  })

  it('falls back to the next safe boundary when one block exceeds the limit', () => {
    const longBlock = `${'x'.repeat(900)}\n\n`
    const text = `short\n\n${longBlock}tail part\n\n`
    const chunks = splitStreamingMarkdown(text, 600)
    expect(chunks[0].text).toBe('short\n\n')
    expect(chunks[1].text).toBe(longBlock)
    expect(join(chunks)).toBe(text)
  })

  it('never splits inside one long open paragraph', () => {
    const longParagraph = 'unbroken list line\n'.repeat(80)
    const text = `intro\n\n${longParagraph}`
    const chunks = splitStreamingMarkdown(text, 600)
    expect(chunks).toEqual([
      { start: 0, text: 'intro\n\n' },
      { start: 7, text: longParagraph },
    ])
  })
})
