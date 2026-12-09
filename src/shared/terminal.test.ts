import { describe, expect, it } from 'vitest'
import {
  isValidTerminalCwd,
  isValidTerminalData,
  isValidTerminalDimensions,
  isValidTerminalId,
  isValidTerminalName,
  TERMINAL_WRITE_MAX_BYTES,
} from './terminal'

describe('terminal IPC validation', () => {
  it('accepts normal ids and rejects hostile ones', () => {
    expect(isValidTerminalId('abc-123_x.y')).toBe(true)
    expect(isValidTerminalId('')).toBe(false)
    expect(isValidTerminalId('a'.repeat(129))).toBe(false)
    expect(isValidTerminalId('a b')).toBe(false)
    expect(isValidTerminalId('a\nb')).toBe(false)
    expect(isValidTerminalId('a/b')).toBe(false)
    expect(isValidTerminalId(null)).toBe(false)
    expect(isValidTerminalId(42)).toBe(false)
  })

  it('accepts normal names and rejects empty/oversized ones', () => {
    expect(isValidTerminalName('Shell 1')).toBe(true)
    expect(isValidTerminalName('   ')).toBe(false)
    expect(isValidTerminalName('x'.repeat(65))).toBe(false)
    expect(isValidTerminalName(undefined)).toBe(false)
  })

  it('requires an absolute-ish working directory', () => {
    expect(isValidTerminalCwd('C:\\Users\\me')).toBe(true)
    expect(isValidTerminalCwd('D:/repo')).toBe(true)
    expect(isValidTerminalCwd('\\\\server\\share')).toBe(true)
    expect(isValidTerminalCwd('/home/me')).toBe(true)
    expect(isValidTerminalCwd('relative/path')).toBe(false)
    expect(isValidTerminalCwd('')).toBe(false)
    expect(isValidTerminalCwd('C:\\')).toBe(true)
  })

  it('bounds write payloads by bytes', () => {
    expect(isValidTerminalData('hello')).toBe(true)
    expect(isValidTerminalData('')).toBe(false)
    expect(isValidTerminalData('x'.repeat(TERMINAL_WRITE_MAX_BYTES + 1))).toBe(false)
  })

  it('bounds dimensions to a sane grid', () => {
    expect(isValidTerminalDimensions(80, 24)).toBe(true)
    expect(isValidTerminalDimensions(1, 1)).toBe(true)
    expect(isValidTerminalDimensions(1001, 24)).toBe(false)
    expect(isValidTerminalDimensions(80, 0)).toBe(false)
    expect(isValidTerminalDimensions(2.5, 24)).toBe(false)
    expect(isValidTerminalDimensions('80', 24)).toBe(false)
  })
})
