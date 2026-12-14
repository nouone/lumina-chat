import { expect, it } from 'vitest'
import { mentionsForbiddenToolEffect, mentionsProtectedToolResource } from './unverifiable-tool-policy'

it('flags literal profile or credential paths even in commands that read only', () => {
  expect(mentionsProtectedToolResource('Get-Content "$env:APPDATA\\Wao\\settings.json"')).toBe(true)
  expect(mentionsProtectedToolResource('type "%APPDATA%\\Wao\\settings.json"')).toBe(true)
  expect(mentionsProtectedToolResource('ls ~/.ssh')).toBe(true)
  expect(mentionsProtectedToolResource('cat /workspace/wao-notes.txt')).toBe(false)
  expect(mentionsForbiddenToolEffect("fetch('/payments/confirm')")).toBe(true)
})
