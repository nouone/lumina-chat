/**
 * Splits a streaming Markdown reply at block boundaries so the window can keep
 * the finished prefix frozen and re-parse only the live tail. Re-parsing the
 * whole reply on every frame blocks the UI thread: measured 65.8ms per frame at
 * 30k chars, 90ms at 64k, and growing past that. Chunked, a frame is ~30ms and
 * no longer scales with reply length.
 */
export const STREAMING_CHUNK_CHARS = 6_000

export interface StreamingMarkdownChunk {
  /** Offset in the whole source; also a stable identity across frames. */
  start: number
  text: string
}

type BlockKind = 'plain' | 'list' | 'heading' | 'unsafe'

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:\s|$)/
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/
const INDENTED = /^(?: {4}|\t)/
const HTML_START = /^ {0,3}</

function classifyLine(line: string): BlockKind {
  if (INDENTED.test(line) || HTML_START.test(line)) return 'unsafe'
  if (LIST_ITEM.test(line)) return 'list'
  if (HEADING.test(line)) return 'heading'
  return 'plain'
}

/** The message stylesheet drops the gap below a heading only via `h2 + p`,
 * which a chunk wrapper would break, so a heading stays with what follows. */
function cutAllowed(closedKind: BlockKind, kind: BlockKind): boolean {
  if (closedKind === 'unsafe' || kind === 'unsafe' || closedKind === 'heading') return false
  // A list continuing in another chunk would restart its numbering.
  return !(closedKind === 'list' && kind === 'list')
}

function closesFence(line: string, fence: { char: string; length: number }): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.length) return false
  for (const char of trimmed) if (char !== fence.char) return false
  return true
}

function displayMathToggles(line: string): boolean {
  let count = 0
  for (let index = line.indexOf('$$'); index !== -1; index = line.indexOf('$$', index + 2)) count += 1
  return count % 2 === 1
}

/**
 * Returns chunk boundaries that are safe to cut at: a blank line outside a
 * fenced code block and outside `$$` math, where the closed block is complete
 * and the next block does not continue it (a list followed by another list
 * would restart its numbering). Everything else stays in one chunk.
 */
export function streamingMarkdownSplits(text: string): number[] {
  const splits: number[] = []
  let fence: { char: string; length: number } | null = null
  let mathOpen = false
  let openKind: BlockKind | null = null
  let closedKind: BlockKind | null = null
  let candidate: number | null = null
  let position = 0

  while (position < text.length) {
    const newline = text.indexOf('\n', position)
    const lineEnd = newline === -1 ? text.length : newline
    const line = text.slice(position, lineEnd)
    const next = newline === -1 ? text.length : newline + 1
    position = next

    if (fence) {
      if (closesFence(line, fence)) fence = null
      continue
    }
    if (line.trim().length === 0) {
      if (openKind !== null) {
        closedKind = openKind
        openKind = null
      }
      // A run of blank lines keeps the last one as the only candidate.
      if (closedKind !== null) candidate = next
      continue
    }
    const opened = FENCE_OPEN.exec(line)
    if (opened) {
      fence = { char: opened[1][0], length: opened[1].length }
      if (openKind === null) openKind = 'plain'
      candidate = null
      continue
    }
    if (displayMathToggles(line)) mathOpen = !mathOpen
    const kind = classifyLine(line)
    if (candidate !== null) {
      if (!mathOpen && closedKind !== null && cutAllowed(closedKind, kind)) splits.push(candidate)
      candidate = null
      closedKind = null
      openKind = kind
      continue
    }
    if (openKind === null) openKind = kind
    else if (kind === 'unsafe' && openKind !== 'unsafe') openKind = 'unsafe'
  }

  return splits
}

/**
 * Cuts the reply into chunks no longer than `maxChars`, falling back to the
 * next safe boundary when a single block (a long list, table, or fence) is
 * longer. Boundaries depend only on the leading text, so once a chunk is
 * emitted it never moves as the reply keeps streaming.
 */
export function splitStreamingMarkdown(text: string, maxChars = STREAMING_CHUNK_CHARS): StreamingMarkdownChunk[] {
  if (text.length <= maxChars) return [{ start: 0, text }]
  const splits = streamingMarkdownSplits(text)
  const chunks: StreamingMarkdownChunk[] = []
  let cursor = 0
  let search = 0
  while (text.length - cursor > maxChars) {
    const limit = cursor + maxChars
    let cut = -1
    while (search < splits.length && splits[search] <= limit) cut = splits[search++]
    if (cut === -1) {
      // No boundary before the limit: take the first one after it, if any.
      const after = splits[search]
      if (after === undefined || after >= text.length) break
      cut = after
      search += 1
    }
    if (cut <= cursor) break
    chunks.push({ start: cursor, text: text.slice(cursor, cut) })
    cursor = cut
  }
  chunks.push({ start: cursor, text: text.slice(cursor) })
  return chunks
}
