// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { useProcessTimelineCollapse } from './useProcessTimelineCollapse'

describe('useProcessTimelineCollapse', () => {
  test('starts collapsed and folds again after each run', () => {
    const { result, rerender } = renderHook(
      ({ generating }: { generating: boolean }) => useProcessTimelineCollapse(generating),
      { initialProps: { generating: false } }
    )
    expect(result.current[0]).toBe(true)

    act(() => result.current[1](false))
    rerender({ generating: false })
    expect(result.current[0]).toBe(false) // a manual expansion stays until the next run

    rerender({ generating: true })
    rerender({ generating: false })
    expect(result.current[0]).toBe(true)
  })
})
