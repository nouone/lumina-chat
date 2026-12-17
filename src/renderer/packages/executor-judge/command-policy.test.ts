import { describe, expect, it } from 'vitest'
import { classifyJudgeRunCommand, classifyLocalRunCommand, classifyRunCommandReadOnly, classifyVitestRunCommand } from './command-policy'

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

  it('treats a quoted pipe as an argument, not a pipeline separator', () => {
    expect(classifyRunCommandReadOnly('rg -n foo src | Select-String -Pattern "a|b"').allowed).toBe(true)
    expect(classifyRunCommandReadOnly("git log --oneline | Select-String -Pattern 'fix|feat'").allowed).toBe(true)
    // The same pattern unquoted splits into a non-filter segment and is denied.
    expect(classifyRunCommandReadOnly('rg -n foo src | Select-String -Pattern a|b').allowed).toBe(false)
  })

  it('classifies the subcommand after a leading git -C <path>', () => {
    expect(classifyRunCommandReadOnly('git -C "H:/x y" status').allowed).toBe(true)
    expect(classifyRunCommandReadOnly('git -C "H:/x y" push').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git -c core.pager=evil status').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git --exec-path=/x status').allowed).toBe(false)
    expect(classifyRunCommandReadOnly('git -C').allowed).toBe(false)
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

describe('classifyJudgeRunCommand (two-tier, fail-closed)', () => {
  it('keeps the read-only tier intact', () => {
    expect(classifyJudgeRunCommand('Get-Content file.txt').allowed).toBe(true)
    expect(classifyJudgeRunCommand('git grep -n foo').allowed).toBe(true)
    expect(classifyJudgeRunCommand('git status --short').allowed).toBe(true)
    expect(classifyJudgeRunCommand('Remove-Item file.txt').allowed).toBe(false)
    expect(classifyJudgeRunCommand('git push').allowed).toBe(false)
  })

  it('allows verification commands that may write build artifacts', () => {
    expect(classifyJudgeRunCommand('npm test').allowed).toBe(true)
    expect(classifyJudgeRunCommand('pnpm test').allowed).toBe(true)
    expect(classifyJudgeRunCommand('yarn test').allowed).toBe(true)
    expect(classifyJudgeRunCommand('npm run typecheck').allowed).toBe(true)
    expect(classifyJudgeRunCommand('pnpm run build').allowed).toBe(true)
    // 7h decision: Judge verification is local-only in main (no install/ci).
    expect(classifyJudgeRunCommand('npm install').allowed).toBe(false)
    expect(classifyJudgeRunCommand('npm ci').allowed).toBe(false)
    expect(classifyJudgeRunCommand('pnpm install').allowed).toBe(false)
    expect(classifyJudgeRunCommand('npx tsc --noEmit').allowed).toBe(true)
    expect(classifyJudgeRunCommand('npx vitest run').allowed).toBe(true)
    expect(classifyJudgeRunCommand('vitest run src').allowed).toBe(true)
    expect(classifyJudgeRunCommand('jest --ci').allowed).toBe(true)
    expect(classifyJudgeRunCommand('eslint src').allowed).toBe(true)
  })

  it('allows chaining verification commands and filter pipelines', () => {
    expect(classifyJudgeRunCommand('pnpm test; npx tsc --noEmit').allowed).toBe(true)
    expect(classifyJudgeRunCommand('pnpm test | Select-String PASS').allowed).toBe(true)
    expect(classifyJudgeRunCommand('git grep -n foo; npm test').allowed).toBe(true)
  })

  it('denies invalid verification usages', () => {
    expect(classifyJudgeRunCommand('npm foo').allowed).toBe(false)
    expect(classifyJudgeRunCommand('npm run').allowed).toBe(false)
    expect(classifyJudgeRunCommand('npx cowsay').allowed).toBe(false)
    expect(classifyJudgeRunCommand('vitest --watch').allowed).toBe(false)
    expect(classifyJudgeRunCommand('tsc -w').allowed).toBe(false)
  })

  it('denies denied syntax and non-allow-listed commands', () => {
    expect(classifyJudgeRunCommand('pnpm test && pnpm test').allowed).toBe(false)
    expect(classifyJudgeRunCommand('pnpm test > out.txt').allowed).toBe(false)
    expect(classifyJudgeRunCommand('curl http://x').allowed).toBe(false)
    expect(classifyJudgeRunCommand('rm file.txt').allowed).toBe(false)
    expect(classifyJudgeRunCommand('').allowed).toBe(false)
  })
})
describe('classifyLocalRunCommand (no network, fail-closed)', () => {
  it('allows test, typecheck and lint runners and package-manager test scripts', () => {
    expect(classifyLocalRunCommand('pnpm exec vitest run src/a.test.ts').allowed).toBe(true)
    expect(classifyLocalRunCommand('pnpm exec tsc --noEmit | Select-String "RunHistory"').allowed).toBe(true)
    expect(classifyLocalRunCommand('pnpm exec tsc --noEmit | Select-String -Pattern "a|b"').allowed).toBe(true)
    expect(classifyLocalRunCommand('pnpm exec tsc --noEmit | Select-String -Pattern a|b').allowed).toBe(false)
    expect(classifyLocalRunCommand('git -C "H:/x y" status').allowed).toBe(true)
    expect(classifyLocalRunCommand('pnpm test').allowed).toBe(true)
    expect(classifyLocalRunCommand('pnpm run test:unit').allowed).toBe(true)
    expect(classifyLocalRunCommand('npx vitest run').allowed).toBe(true)
    expect(classifyLocalRunCommand('git status --short').allowed).toBe(true)
  })

  it('allows local git add and commit', () => {
    expect(classifyLocalRunCommand('git add src/a.ts').allowed).toBe(true)
    expect(classifyLocalRunCommand('git commit -m "fix(main): reject duplicate send"').allowed).toBe(true)
    expect(classifyLocalRunCommand('git add src/a.ts; git commit -m "test: x"').allowed).toBe(true)
  })

  it('denies installs, arbitrary scripts, watchers and anything that reaches the network', () => {
    expect(classifyLocalRunCommand('pnpm install').allowed).toBe(false)
    expect(classifyLocalRunCommand('npm ci').allowed).toBe(false)
    expect(classifyLocalRunCommand('pnpm run deploy').allowed).toBe(false)
    expect(classifyLocalRunCommand('pnpm exec curl http://x').allowed).toBe(false)
    expect(classifyLocalRunCommand('pnpm exec vitest --watch').allowed).toBe(false)
    for (const git of ['push', 'pull', 'fetch', 'clone http://x', 'remote add o http://x', 'reset --hard', 'checkout main', '-c core.sshCommand=x status']) {
      expect(classifyLocalRunCommand(`git ${git}`).allowed).toBe(false)
    }
    expect(classifyLocalRunCommand('curl http://x').allowed).toBe(false)
    expect(classifyLocalRunCommand('pnpm test && git push').allowed).toBe(false)
  })

  it('does not widen the Judge policy', () => {
    expect(classifyJudgeRunCommand('git commit -m "x"').allowed).toBe(false)
    expect(classifyJudgeRunCommand('git add a.ts').allowed).toBe(false)
  })
})

describe('classifyVitestRunCommand (no approval prompt)', () => {
  it('allows vitest in its usual forms, with read-only filters', () => {
    expect(classifyVitestRunCommand('pnpm exec vitest run src/a.test.ts | Select-Object -Last 40').allowed).toBe(true)
    expect(classifyVitestRunCommand('npx vitest run').allowed).toBe(true)
    expect(classifyVitestRunCommand('vitest run src/a.test.ts').allowed).toBe(true)
  })

  it('does not extend to other commands, watch mode, redirection or installs', () => {
    expect(classifyVitestRunCommand('pnpm exec tsc --noEmit').allowed).toBe(false)
    expect(classifyVitestRunCommand('git commit -m "x"').allowed).toBe(false)
    expect(classifyVitestRunCommand('pnpm install').allowed).toBe(false)
    expect(classifyVitestRunCommand('npx vitest --watch').allowed).toBe(false)
    expect(classifyVitestRunCommand('npx vitest run > out.log').allowed).toBe(false)
    expect(classifyVitestRunCommand('npx vitest run; curl http://x').allowed).toBe(false)
  })
})
