import { describe, expect, it } from 'vitest'
import { classifyRunCommandReadOnly } from './command-policy'

describe('classifyRunCommandReadOnly (fail-closed)', () => {
  it('allows plain read-only cmdlets', () => {
    expect(classifyRunCommandReadOnly('Get-Content file.txt').allowed).toBe(true)
    expect(classifyRunCommandReadOnly("Get-ChildItem 'H:\\src'").allowed).toBe(true)
    expect(classifyRunCommandReadOnly('Test-Path file.txt').allowed).toBe(true)
  })

  it('allows read-only pipelines of filters', () => {
    expect(classifyRunCommandReadOnly("Get-Content a.ts | Select-String -Pattern 'foo'").allowed).toBe(true)
    // Script blocks are denied syntax even inside filters.
    expect(
      classifyRunCommandReadOnly('Get-ChildItem . -Recurse -Filter *.ts | Measure-Object').allowed
    ).toBe(true)
    expect(
      classifyRunCommandReadOnly("Get-ChildItem . | Where-Object { $_.Name -like 'a*' } | Measure-Object").allowed
    ).toBe(false) // script block denied
  })

  it('allows read-only git subcommands', () => {
    expect(classifyRunCommandReadOnly('git grep -n foo').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git log --oneline -5').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git diff HEAD~1').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git status --short').allowed).toBe(true)
  })

  it('denies mutating git subcommands', () => {
    expect(classifyRunCommandReadOnly('git commit -m x').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git push').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git checkout main').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git branch -D feature').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git tag v1').allowed).toBe(false) // not a listing
    expect(classifyRunCommandReadOnly('git tag --list').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git config --get user.name').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git config user.name x').allowed).toBe(false)
  })

  it('denies unknown commands', () => {
    expect(classifyRunCommandReadOnly('Remove-Item file.txt').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('npm install').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('curl http://x').allowed).toBe(false)
  })

  it('denies denied syntax', () => {
    expect(classifyRunCommandReadOnly('Get-Content a; Remove-Item b').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('Get-Content a && Get-Content b').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('Get-Content a > out.txt').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('Get-Content $(Get-Date)').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('Get-ChildItem | Where-Object { $_.Length -gt 0 }').allowed).toBe(false)
    expect(classifyRunCommandReadOnly("Get-Content a; x = 1").allowed).toBe(false)
    expect(classifyRunCommandReadOnly("Write-Output `whoami`").allowed).toBe(false)
  })

  it('denies non-allow-listed pipeline segments', () => {
    expect(classifyRunCommandReadOnly('Get-Content a | npm test').allowed).toBe(false)
  })

  it('denies read-only commands chained after a filter segment', () => {
    // A filter consumes the pipeline; starting a new command after it without
    // `;` is not a valid read-only chain.
    expect(classifyRunCommandReadOnly('Get-Content a | Get-Content b').allowed).toBe(false)
  })

  it('allows allow-listed executables as pipeline leaders', () => {
    expect(classifyRunCommandReadOnly('rg -n foo src').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('rg -n foo src | Select-Object -First 5').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('grep -rn foo src').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git grep -n foo').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git grep -n foo | Select-String bar').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git log --oneline | Select-String fix').allowed).toBe(true)
  })

  it('is fail-closed on empty and malformed input', () => {
    expect(classifyRunCommandReadOnly('').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('   ').allowed).toBe(false)
    expect(classifyRunCommandReadOnly("Get-Content 'unbalanced").allowed).toBe(false)
  })
})