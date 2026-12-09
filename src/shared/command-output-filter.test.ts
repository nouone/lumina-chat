import { describe, expect, test } from 'vitest'
import {
  applyCommandOutputFilter,
  commandOutputFilterSchema,
  filterCommandOutputStream,
  formatCommandOutputFilterNotice,
  normalizeCommandOutputFilter,
  readCommandOutputFilterSummary,
} from './command-output-filter'

/** 1,000 lines, each long enough that the whole stream exceeds the 6 KB inline preview many times. */
function rawOutput(uniqueToken: string): string {
  return [
    ...Array.from({ length: 999 }, (_, index) => `line ${index + 1} ${'pad'.repeat(12)}`),
    `${uniqueToken} ${'pad'.repeat(12)}`,
  ].join('\n')
}

describe('normalizeCommandOutputFilter', () => {
  test('accepts the model-facing and canonical spellings', () => {
    expect(normalizeCommandOutputFilter(undefined)).toBeUndefined()
    expect(normalizeCommandOutputFilter({ patterns: ['a'] })).toEqual({
      patterns: ['a'],
      contextLines: 0,
      ignoreCase: false,
    })
    expect(normalizeCommandOutputFilter({ patterns: ['a'], context_lines: 2, ignore_case: true })).toMatchObject({
      contextLines: 2,
      ignoreCase: true,
    })
    expect(normalizeCommandOutputFilter({ patterns: ['a'], contextLines: 2, ignoreCase: true })).toMatchObject({
      contextLines: 2,
      ignoreCase: true,
    })
  })

  test.each([
    [{ patterns: [] }, 'non-empty array'],
    [{ patterns: [''] }, 'non-empty literal substrings'],
    [{ patterns: [123 as unknown as string] }, 'non-empty literal substrings'],
    [{ patterns: Array.from({ length: 21 }, (_, index) => `p${index}`) }, 'more than 20 patterns'],
    [{ patterns: ['x'.repeat(201)] }, 'must not exceed 200 characters'],
    [{ patterns: ['a'], context_lines: 6 }, 'integer from 0 to 5'],
    [{ patterns: ['a'], context_lines: -1 }, 'integer from 0 to 5'],
    [{ patterns: ['a'], context_lines: 1.5 }, 'integer from 0 to 5'],
  ])('rejects %j', (raw, message) => {
    expect(() => normalizeCommandOutputFilter(raw)).toThrow(message)
  })
})

describe('filterCommandOutputStream', () => {
  test('keeps a match that sits far past the inline preview limit, verbatim', () => {
    const text = rawOutput('ZZ_UNIQUE_TAIL_MATCH')
    // The proof condition: the unique token is beyond every inline preview bound used in the app.
    expect(Buffer.byteLength(text)).toBeGreaterThan(40_000)
    expect(text.indexOf('ZZ_UNIQUE_TAIL_MATCH')).toBeGreaterThan(6_000)

    const filtered = filterCommandOutputStream(text, {
      patterns: ['ZZ_UNIQUE_TAIL_MATCH'],
      contextLines: 0,
      ignoreCase: false,
    })

    expect(filtered.text).toBe(`ZZ_UNIQUE_TAIL_MATCH ${'pad'.repeat(12)}`)
    expect(filtered).toMatchObject({ matchedLines: 1, keptLines: 1, totalLines: 1000 })
  })

  test('merges overlapping context windows into one run with a single interior marker', () => {
    const text = ['a1', 'a2', 'b1', 'a3', 'c1', 'c2', 'c3', 'd1', 'd2', 'e1'].join('\n')
    const filtered = filterCommandOutputStream(text, { patterns: ['a'], contextLines: 1, ignoreCase: false })

    expect(filtered.text).toBe(['a1', 'a2', 'b1', 'a3', 'c1'].join('\n'))
    expect(filtered).toMatchObject({ matchedLines: 3, keptLines: 5, totalLines: 10 })
  })

  test('never emits a leading or trailing skip marker', () => {
    const text = ['skip', 'skip', 'KEEP', 'skip', 'skip'].join('\n')
    const filtered = filterCommandOutputStream(text, { patterns: ['KEEP'], contextLines: 0, ignoreCase: false })
    expect(filtered.text).toBe('KEEP')
  })

  test('emits no marker for a gap before a kept run that starts mid-stream', () => {
    const text = ['a', 'b', 'c', 'KEEP1', 'KEEP2'].join('\n')
    const filtered = filterCommandOutputStream(text, { patterns: ['KEEP'], contextLines: 1, ignoreCase: false })

    expect(filtered.text).toBe(['c', 'KEEP1', 'KEEP2'].join('\n'))
    expect(filtered).toMatchObject({ matchedLines: 2, keptLines: 3, totalLines: 5 })
  })

  test('matches case-insensitively while returning the original line text', () => {
    const filtered = filterCommandOutputStream('Header\nFaIlure here', {
      patterns: ['failure'],
      contextLines: 0,
      ignoreCase: true,
    })
    expect(filtered.text).toBe('FaIlure here')
    expect(filtered).toMatchObject({ matchedLines: 1, keptLines: 1, totalLines: 2 })
  })

  test('returns nothing but full counts when no line matches', () => {
    const filtered = filterCommandOutputStream(rawOutput('ZZ_UNIQUE_TAIL_MATCH'), {
      patterns: ['nope'],
      contextLines: 2,
      ignoreCase: false,
    })
    expect(filtered).toEqual({ text: '', matchedLines: 0, keptLines: 0, totalLines: 1000 })
  })

  test('treats empty streams as zero lines', () => {
    const filter = { patterns: ['a'], contextLines: 0, ignoreCase: false }
    expect(filterCommandOutputStream('', filter)).toEqual({ text: '', matchedLines: 0, keptLines: 0, totalLines: 0 })
  })
})

describe('applyCommandOutputFilter', () => {
  test('filters both streams and reports counts over the complete raw output', () => {
    const stdout = rawOutput('ZZ_OUT_TAIL')
    const stderr = ['warning one', ...Array.from({ length: 200 }, (_, index) => `noise ${index}`), 'ZZ_ERR_TAIL'].join(
      '\n'
    )

    const filtered = applyCommandOutputFilter(stdout, stderr, {
      patterns: ['ZZ_OUT_TAIL', 'ZZ_ERR_TAIL'],
      contextLines: 1,
      ignoreCase: false,
    })

    expect(filtered.stdout).toContain('ZZ_OUT_TAIL')
    expect(filtered.stderr).toContain('ZZ_ERR_TAIL')
    expect(filtered.stderr).toContain('noise 199')
    expect(filtered.stderr).not.toContain('warning one')
    expect(filtered.summary).toEqual({
      patterns: ['ZZ_OUT_TAIL', 'ZZ_ERR_TAIL'],
      contextLines: 1,
      ignoreCase: false,
      matchedLines: 2,
      keptLines: 4,
      totalLines: 1202,
    })
  })
})

describe('commandOutputFilterSchema', () => {
  test('describes the same contract every execution tool exposes', () => {
    const schema = commandOutputFilterSchema()
    expect(schema).toMatchObject({
      type: 'object',
      required: ['patterns'],
      additionalProperties: false,
    })
    expect(schema.properties.patterns).toMatchObject({ type: 'array', minItems: 1, maxItems: 20 })
    expect(schema.properties.patterns.items).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 })
    expect(schema.properties.context_lines).toMatchObject({ type: 'integer', minimum: 0, maximum: 5 })
    expect(schema.properties.ignore_case).toMatchObject({ type: 'boolean' })
    const text = JSON.stringify(schema)
    expect(text).toContain('Literal substrings, not regular expressions')
    expect(text).toContain('before truncation')
    expect(text).toContain('like grep -C')
  })
})

describe('readCommandOutputFilterSummary', () => {
  test('accepts a summary that crossed a process boundary', () => {
    expect(
      readCommandOutputFilterSummary({
        patterns: ['FAIL', 42],
        contextLines: 1,
        ignoreCase: true,
        matchedLines: 2,
        keptLines: 5,
        totalLines: 103,
      })
    ).toEqual({
      patterns: ['FAIL'],
      contextLines: 1,
      ignoreCase: true,
      matchedLines: 2,
      keptLines: 5,
      totalLines: 103,
    })
  })

  test('returns undefined only when no summary was reported, and defaults missing counts to zero', () => {
    expect(readCommandOutputFilterSummary(undefined)).toBeUndefined()
    expect(readCommandOutputFilterSummary(null)).toBeUndefined()
    expect(readCommandOutputFilterSummary('FAIL')).toBeUndefined()
    expect(readCommandOutputFilterSummary({ patterns: ['x'] })).toEqual({
      patterns: ['x'],
      contextLines: 0,
      ignoreCase: false,
      matchedLines: 0,
      keptLines: 0,
      totalLines: 0,
    })
  })
})

describe('formatCommandOutputFilterNotice', () => {
  const summary = {
    patterns: ['FAIL'],
    contextLines: 1,
    ignoreCase: false,
    matchedLines: 2,
    keptLines: 5,
    totalLines: 103,
  }

  test('reports what survived and points at the unfiltered capture', () => {
    expect(formatCommandOutputFilterNotice(summary, true)).toBe(
      'Output filter applied (patterns: "FAIL"; 1 context line; case-sensitive): showing 5 of 103 lines; 2 matched. ' +
        'Kept lines are verbatim and [... N lines skipped ...] marks omitted ranges. ' +
        'The exit code is unchanged. The full output capture is unfiltered.'
    )
  })

  test('states plainly when nothing matched', () => {
    const notice = formatCommandOutputFilterNotice({ ...summary, matchedLines: 0, keptLines: 0 }, false)
    expect(notice).toContain('none of the 103 output lines matched')
    expect(notice).toContain('Re-run without output_filter')
    expect(notice).toContain('case-sensitive')
  })

  test('describes the filter options the model actually chose', () => {
    const notice = formatCommandOutputFilterNotice(
      { patterns: ['a', 'b'], contextLines: 0, ignoreCase: true, matchedLines: 1, keptLines: 1, totalLines: 1 },
      false
    )
    expect(notice).toContain('patterns: "a", "b"; no context lines; case-insensitive')
    expect(notice).not.toContain('capture')
  })
})
