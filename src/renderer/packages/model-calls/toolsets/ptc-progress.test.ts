import { describe, expect, it, vi } from 'vitest'
import { clearPtcProgress, getPtcProgress, recordPtcOperation, subscribePtcProgress } from './ptc-progress'

describe('ptc-progress', () => {
  it('records operations per outer tool call and notifies subscribers', () => {
    const key = `progress-record-${Date.now()}`
    const listener = vi.fn()
    const unsubscribe = subscribePtcProgress(key, listener)

    expect(getPtcProgress(key)).toBeUndefined()
    recordPtcOperation(key, 'search_files')
    expect(getPtcProgress(key)).toMatchObject({ operations: 1, lastTool: 'search_files' })
    recordPtcOperation(key, 'run_command')
    expect(getPtcProgress(key)).toMatchObject({ operations: 2, lastTool: 'run_command' })
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    recordPtcOperation(key, 'read_file')
    expect(listener).toHaveBeenCalledTimes(2)
    clearPtcProgress(key)
  })

  it('clearing drops the entry and notifies once', () => {
    const key = `progress-clear-${Date.now()}`
    recordPtcOperation(key, 'run_command')
    const listener = vi.fn()
    const unsubscribe = subscribePtcProgress(key, listener)

    clearPtcProgress(key)
    expect(getPtcProgress(key)).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(1)

    // Clearing an unknown key is a no-op and notifies nobody.
    clearPtcProgress(key)
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('keys executions independently', () => {
    const first = `progress-a-${Date.now()}`
    const second = `progress-b-${Date.now()}`
    recordPtcOperation(first, 'read_file')
    recordPtcOperation(second, 'search_files')
    recordPtcOperation(second, 'search_files')
    expect(getPtcProgress(first)).toMatchObject({ operations: 1, lastTool: 'read_file' })
    expect(getPtcProgress(second)).toMatchObject({ operations: 2, lastTool: 'search_files' })
    clearPtcProgress(first)
    clearPtcProgress(second)
  })
})
