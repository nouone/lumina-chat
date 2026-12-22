// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import type { SessionFolder } from '@shared/types'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const { setSessionFolderPromptMock } = vi.hoisted(() => ({
  setSessionFolderPromptMock: vi.fn(async (_folderId: string, _prompt: string) => undefined),
}))

vi.mock('@/stores/session/folders', () => ({
  setSessionFolderPrompt: setSessionFolderPromptMock,
}))

import { useProjectPromptEditor } from './useProjectPromptEditor'

const folders: SessionFolder[] = [
  { id: 'a', name: 'Alpha', prompt: 'Alpha prompt' },
  { id: 'b', name: 'Beta' },
]

function writeCalls() {
  return setSessionFolderPromptMock.mock.calls.map(([id, text]) => [id, text])
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  setSessionFolderPromptMock.mockResolvedValue(undefined)
})

describe('useProjectPromptEditor', () => {
  test('shows the selected project prompt and an empty box when it inherits', () => {
    const alpha = renderHook(() => useProjectPromptEditor(folders, 'a'))
    expect(alpha.result.current.value).toBe('Alpha prompt')

    const beta = renderHook(() => useProjectPromptEditor(folders, 'b'))
    expect(beta.result.current.value).toBe('')

    const global = renderHook(() => useProjectPromptEditor(folders, ''))
    expect(global.result.current.value).toBe('')
  })

  test('a pending edit on one project never shows up as another project text', () => {
    const { result, rerender } = renderHook(
      ({ folderId }: { folderId: string }) => useProjectPromptEditor(folders, folderId),
      { initialProps: { folderId: 'b' } }
    )

    act(() => result.current.change('Beta prompt'))
    rerender({ folderId: 'a' })

    // The pending Beta edit is still held against Beta, and Alpha reads its own.
    expect(result.current.value).toBe('Alpha prompt')
  })

  test('persists automatically after the debounce window', () => {
    const { result } = renderHook(() => useProjectPromptEditor(folders, 'b'))

    act(() => result.current.change('Beta prompt'))
    expect(setSessionFolderPromptMock).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(writeCalls()).toEqual([['b', 'Beta prompt']])
  })

  test('rapid switching while editing writes each project once, with its own text', () => {
    const { result, rerender } = renderHook(
      ({ folderId }: { folderId: string }) => useProjectPromptEditor(folders, folderId),
      { initialProps: { folderId: 'a' } }
    )

    act(() => result.current.change('Alpha v2'))
    rerender({ folderId: 'b' })
    act(() => result.current.change('Beta v1'))
    rerender({ folderId: 'a' })
    act(() => result.current.change('Alpha v3'))

    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(writeCalls()).toEqual([
      ['a', 'Alpha v3'],
      ['b', 'Beta v1'],
    ])
    expect(result.current.value).toBe('Alpha v3')
  })

  test('switching projects flushes the pending edit instead of dropping it', () => {
    const { result, rerender } = renderHook(({ folderId }: { folderId: string }) => useProjectPromptEditor(folders, folderId), {
      initialProps: { folderId: 'a' },
    })

    act(() => result.current.change('Alpha v2'))
    // Chat Settings flushes before changing the selection.
    act(() => result.current.flush())
    rerender({ folderId: 'b' })

    expect(writeCalls()).toEqual([['a', 'Alpha v2']])
    expect(setSessionFolderPromptMock).toHaveBeenCalledTimes(1)
  })

  test('closing the settings page writes the latest edit', () => {
    const { result, unmount } = renderHook(() => useProjectPromptEditor(folders, 'b'))

    act(() => result.current.change('Beta last words'))
    unmount()

    expect(writeCalls()).toEqual([['b', 'Beta last words']])
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(setSessionFolderPromptMock).toHaveBeenCalledTimes(1)
  })

  test('an empty box clears the project prompt through the same write path', () => {
    const { result } = renderHook(() => useProjectPromptEditor(folders, 'a'))

    act(() => result.current.change(''))
    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(writeCalls()).toEqual([['a', '']])
  })
})
