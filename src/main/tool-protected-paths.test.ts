import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { assertToolPathAllowed } from './tool-protected-paths'

it('rejects a profile read and a junction to the profile before invoking the reader', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumina-tool-policy-'))
  try {
    const profile = path.join(root, 'Wao')
    const alias = path.join(root, 'alias')
    const credential = path.join(root, '.ssh')
    mkdirSync(profile)
    mkdirSync(credential)
    symlinkSync(profile, alias, 'junction')
    const read = vi.fn()
    function managedRead(target: string) {
      assertToolPathAllowed(target, [profile])
      return read(target)
    }
    expect(() => managedRead(profile)).toThrow(/credential location is denied/)
    expect(() => managedRead(path.join(alias, 'settings.json'))).toThrow(/credential location is denied/)
    expect(() => managedRead(credential)).toThrow(/credential location is denied/)
    expect(() => assertToolPathAllowed(root, [profile], true)).toThrow(/credential location is denied/)
    expect(read).not.toHaveBeenCalled()
    expect(() => managedRead(path.join(root, 'notes.txt'))).not.toThrow()
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
