import { describe, expect, it } from 'vitest'
import { evaluateToolCallPolicy } from './tool-policy'
import type { SafetyLists } from './safety-lists'

const safety: SafetyLists = {
  blockedSites: [],
  protectedFolders: [],
  alwaysAskCommands: [],
}

function unattendedRunCommand(command: string) {
  return evaluateToolCallPolicy({
    toolName: 'run_command',
    args: { command },
    actionClass: 'unverifiable',
    safety,
    tainted: false,
    unattended: true,
    judge: false,
    approved: false,
    approvalMode: 'always_ask',
  })
}

describe('unattended run_command: local-only commands run without an approver', () => {
  it('still denies a non-local unverifiable command outright', () => {
    const decision = unattendedRunCommand('fnm use 22')
    expect(decision.outcome).toBe('denied')
    expect(decision.reason).toBe('Unverifiable tools are unavailable to unattended runs.')
  })

  it('allows a local verification command (pnpm run check)', () => {
    const decision = unattendedRunCommand('pnpm run check')
    expect(decision.outcome).toBe('allowed')
    expect(decision.localOnly).toBe(true)
  })

  it('allows a local typecheck command (tsc --noEmit)', () => {
    const decision = unattendedRunCommand('tsc --noEmit')
    expect(decision.outcome).toBe('allowed')
  })

  it('allows local git add/commit', () => {
    expect(unattendedRunCommand('git add -A').outcome).toBe('allowed')
    expect(unattendedRunCommand('git commit -m "wip"').outcome).toBe('allowed')
  })

  it('still denies a local-shaped command that is on the always-ask list', () => {
    const decision = evaluateToolCallPolicy({
      toolName: 'run_command',
      args: { command: 'pnpm run check' },
      actionClass: 'unverifiable',
      safety: { ...safety, alwaysAskCommands: ['pnpm'] },
      tainted: false,
      unattended: true,
      judge: false,
      approved: false,
      approvalMode: 'always_ask',
    })
    expect(decision.outcome).toBe('denied')
  })

  it('still denies a non-run_command unverifiable tool when unattended', () => {
    const decision = evaluateToolCallPolicy({
      toolName: 'user_exec',
      args: { command: 'pnpm run check' },
      actionClass: 'unverifiable',
      safety,
      tainted: false,
      unattended: true,
      judge: false,
      approved: false,
      approvalMode: 'always_ask',
    })
    expect(decision.outcome).toBe('denied')
  })

  it('a local-only command also tainted is allowed unattended (localOnly already exempts it from taint)', () => {
    const decision = evaluateToolCallPolicy({
      toolName: 'run_command',
      args: { command: 'git commit -m "wip"' },
      actionClass: 'unverifiable',
      safety,
      tainted: true,
      unattended: true,
      judge: false,
      approved: false,
      approvalMode: 'always_ask',
    })
    expect(decision.outcome).toBe('allowed')
  })
})
