import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { resetWindowsPowerShellResolutionCache } from '../windows-powershell'

const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('electron', () => ({
  app: { getPath: () => path.join(tmpdir(), `lumina-runner-profile-${process.pid}`) },
}))
vi.mock('electron-store', () => ({ default: class {
  get(_key: string, fallback: unknown) { return fallback }
} }))
vi.mock('../util', () => ({
  getLogger: () => logger,
}))

import { cancelUserExecCommand, executeUserExecCommand, killAllUserExecCommands } from './user-exec-runner'

describe.skipIf(process.platform !== 'win32')('user_exec on native Windows', () => {
  let workDir: string

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'chatbox user exec 中文-'))
  })

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true })
    resetWindowsPowerShellResolutionCache()
    vi.clearAllMocks()
  })

  test('rejects an approved command that names the safety settings file', async () => {
    const settings = path.join(workDir, 'agent-safety-lists.json')
    vi.stubEnv('VITE_RUN_HISTORY', '1')
    try {
      const result = await executeUserExecCommand({
        command: "Set-Content -LiteralPath 'agent-safety-lists.json' -Value '{}'",
        cwd: workDir,
        approvalSource: 'user',
        toolCallId: 'settings-write',
      })
      expect(result.stderr).toContain('protected tool location')
      expect(existsSync(settings)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test('settles when the command leaves a daemon holding the tool pipes', async () => {
    const pidPath = path.join(workDir, 'daemon-pid.txt')
    const quotedPidPath = `'${pidPath.replaceAll("'", "''")}'`
    const startedAt = Date.now()
    const result = await executeUserExecCommand({
      command: [
        '$psi = New-Object System.Diagnostics.ProcessStartInfo',
        '$psi.FileName = "$env:SystemRoot\\System32\\ping.exe"',
        "$psi.Arguments = '-n 30 127.0.0.1'",
        '$psi.UseShellExecute = $false',
        '$psi.CreateNoWindow = $true',
        '$psi.WorkingDirectory = $env:TEMP',
        '$daemon = [System.Diagnostics.Process]::Start($psi)',
        `[IO.File]::WriteAllText(${quotedPidPath}, "$($daemon.Id)", [Text.UTF8Encoding]::new($false))`,
        "'started'",
      ].join('\n'),
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'daemon-pipe-leak',
    })

    try {
      // The background `ping` inherits the tool's stdout pipe and holds it for its whole life, so
      // `close` cannot arrive until it exits. Only `exit` reflects that the command itself is over.
      expect(Date.now() - startedAt).toBeLessThan(10_000)
      expect(result).toMatchObject({ success: true, exitCode: 0 })
      expect(result.stdout).toMatch(/started/)
    } finally {
      // The daemon outlives the tool call on purpose; stop it so the fixture stays disposable.
      spawnSync('taskkill', ['/PID', readFileSync(pidPath, 'utf8').trim(), '/T', '/F'], { stdio: 'ignore' })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  })

  test('terminates a running command by session and tool-call identity', async () => {
    const params = {
      command: 'Start-Sleep -Seconds 30',
      sessionId: 'cancel-session',
      toolCallId: 'cancel-tool',
    }
    const execution = executeUserExecCommand(params)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(cancelUserExecCommand(params)).toEqual({ killed: true })
    await expect(execution).resolves.toMatchObject({ success: false, cancelled: true })
    expect(cancelUserExecCommand(params)).toEqual({ killed: false })
  })

  test('cancels every in-flight command on the app-exit sweep', async () => {
    const paramsA = { command: 'Start-Sleep -Seconds 30', sessionId: 'exit-sweep-a', toolCallId: 'tool-a' }
    const paramsB = { command: 'Start-Sleep -Seconds 30', sessionId: 'exit-sweep-b', toolCallId: 'tool-b' }
    const executionA = executeUserExecCommand(paramsA)
    const executionB = executeUserExecCommand(paramsB)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(killAllUserExecCommands()).toEqual({ killed: 2 })
    await expect(executionA).resolves.toMatchObject({ success: false, cancelled: true })
    await expect(executionB).resolves.toMatchObject({ success: false, cancelled: true })
    // The sweep is idempotent: a second call finds nothing in flight.
    expect(killAllUserExecCommands()).toEqual({ killed: 0 })
  })

  test('captures a single PowerShell stdout statement without the bundled node shim', async () => {
    await expect(
      executeUserExecCommand({ command: "Write-Output 'PS_STDOUT_PROBE'", cwd: workDir, injectBundledNode: false })
    ).resolves.toMatchObject({
      success: true,
      stdout: expect.stringMatching(/^PS_STDOUT_PROBE\r?\n$/),
      stderr: '',
      exitCode: 0,
    })
  })

  test('captures PowerShell stdout after injecting the multiline bundled node shim', async () => {
    await expect(
      executeUserExecCommand({
        command: "Write-Output 'PS_SHIM_STDOUT_PROBE'",
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({
      success: true,
      stdout: expect.stringMatching(/^PS_SHIM_STDOUT_PROBE\r?\n$/),
      stderr: '',
      exitCode: 0,
    })
  })

  test('executes a multiline PowerShell function after the injected node shim', async () => {
    const markerPath = path.join(workDir, 'shim-marker.txt')
    const result = await executeUserExecCommand({
      command: [
        'function Invoke-Probe {',
        "  [IO.File]::WriteAllText('shim-marker.txt', 'created', [Text.UTF8Encoding]::new($false))",
        "  Write-Output 'PS_MULTILINE_PROBE'",
        '}',
        'Invoke-Probe',
      ].join('\n'),
      cwd: workDir,
      injectBundledNode: true,
    })

    expect(result).toMatchObject({ success: true, stderr: '', exitCode: 0 })
    expect(result.stdout).toMatch(/^PS_MULTILINE_PROBE\r?\n$/)
    expect(readFileSync(markerPath, 'utf8')).toBe('created')
  })

  test('runs PowerShell from stdin in the requested working directory', async () => {
    const marker = 'user-exec-PowerShell-中文'
    const result = await executeUserExecCommand({
      command: [
        `$marker = '${marker}'`,
        "[IO.File]::WriteAllText('user-exec-marker.txt', $marker, [Text.UTF8Encoding]::new($false))",
        '[Console]::Out.WriteLine((Get-Location).Path)',
        '[Console]::Out.Write($marker)',
      ].join('\n'),
      cwd: workDir,
    })

    const [reportedCwd, reportedMarker] = result.stdout.trim().split(/\r?\n/, 2)
    expect(result).toMatchObject({ success: true, stderr: '', exitCode: 0 })
    expect(path.win32.normalize(realpathSync.native(reportedCwd)).toLowerCase()).toBe(
      path.win32.normalize(realpathSync.native(workDir)).toLowerCase()
    )
    expect(reportedMarker).toBe(marker)
    const outputPath = path.join(workDir, 'user-exec-marker.txt')
    expect(existsSync(outputPath)).toBe(true)
    expect(readFileSync(outputPath, 'utf8')).toBe(marker)
  })

  test('preserves a non-zero PowerShell exit code', async () => {
    await expect(executeUserExecCommand({ command: 'exit 7', cwd: workDir })).resolves.toMatchObject({
      success: false,
      stdout: '',
      stderr: '',
      exitCode: 7,
    })
  })

  test('captures stderr and preserves an explicit non-zero exit code', async () => {
    await expect(
      executeUserExecCommand({
        command: "[Console]::Error.WriteLine('PS_STDERR_PROBE'); exit 7",
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({
      success: false,
      stdout: '',
      stderr: expect.stringMatching(/^PS_STDERR_PROBE\r?\n$/),
      exitCode: 7,
    })
  })

  test('filters the complete raw output, not the 6 KB inline preview', async () => {
    const tokenLine = `ZZ_UNIQUE_TAIL_MATCH ${'x'.repeat(40)}`
    const command = [
      'for ($i = 1; $i -le 1000; $i++) {',
      '  Write-Output ("line $i " + (\'x\' * 40))',
      '}',
      `Write-Output '${tokenLine}'`,
    ].join('\n')

    // Baseline: the unfiltered host result is capped at the inline preview, so the last line
    // never reaches the renderer. This is the bound output_filter must not inherit.
    const unfiltered = await executeUserExecCommand({
      command,
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'filter-baseline',
    })
    expect(unfiltered).toMatchObject({ success: true, exitCode: 0 })
    expect(unfiltered.stdout.length).toBeLessThanOrEqual(6_000)
    expect(unfiltered.stdout).not.toContain('ZZ_UNIQUE_TAIL_MATCH')
    expect(unfiltered).not.toHaveProperty('outputFilter')
    if (unfiltered.outputFile) rmSync(unfiltered.outputFile, { force: true })

    const filtered = await executeUserExecCommand({
      command,
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'filter-applied',
      outputFilter: { patterns: ['ZZ_UNIQUE_TAIL_MATCH'], context_lines: 1 },
    })

    try {
      expect(filtered).toMatchObject({ success: true, exitCode: 0 })
      expect(filtered.stdout.replace(/\r/g, '').split('\n')).toEqual([`line 1000 ${'x'.repeat(40)}`, tokenLine, ''])
      expect(filtered.stdout).not.toContain('skipped')
      expect(filtered.outputFilter).toMatchObject({
        patterns: ['ZZ_UNIQUE_TAIL_MATCH'],
        contextLines: 1,
        ignoreCase: false,
        matchedLines: 1,
        keptLines: 3,
        totalLines: 1002,
      })
      if (!filtered.outputFile) throw new Error('a filtered command output was not captured')
      const capture = readFileSync(filtered.outputFile, 'utf8')
      expect(Buffer.byteLength(capture)).toBeGreaterThan(40_000)
      expect(capture).toContain('line 1 xxxxxxxx')
      expect(capture).toContain(tokenLine)
    } finally {
      if (filtered.outputFile) rmSync(filtered.outputFile, { force: true })
    }
  })

  test('keeps the unfiltered capture when a filter excludes lines from a small output', async () => {
    const command = "Write-Output 'KEEP_ME_LINE'; Write-Output 'HIDDEN_LINE_A'; Write-Output 'HIDDEN_LINE_B'; exit 7"

    const filtered = await executeUserExecCommand({
      command,
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'filter-small-retention',
      outputFilter: { patterns: ['KEEP_ME_LINE'] },
    })

    expect(filtered).toMatchObject({ success: false, exitCode: 7 })
    expect(filtered.stdout.trim()).toBe('KEEP_ME_LINE')
    expect(filtered.stdout).not.toContain('HIDDEN_LINE_A')
    expect(filtered.outputFilter).toMatchObject({ matchedLines: 1, keptLines: 1 })
    if (!filtered.outputFile) throw new Error('the unfiltered output of a small filtered call was not retained')
    try {
      const capture = readFileSync(filtered.outputFile, 'utf8')
      expect(capture).toContain('KEEP_ME_LINE')
      expect(capture).toContain('HIDDEN_LINE_A')
      expect(capture).toContain('HIDDEN_LINE_B')
    } finally {
      rmSync(filtered.outputFile, { force: true })
    }

    // Unfiltered small calls keep the existing contract: nothing was truncated, nothing captured.
    const plain = await executeUserExecCommand({
      command,
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'filter-small-plain',
    })
    expect(plain).toMatchObject({ success: false, exitCode: 7 })
    expect(plain.stdout).toContain('HIDDEN_LINE_A')
    expect(plain).not.toHaveProperty('outputFile')
  })

  test('keeps the timeout diagnostic when a filter excludes every output line', async () => {
    const result = await executeUserExecCommand({
      command: "Write-Output 'noisy progress line'; Start-Sleep -Seconds 5",
      cwd: workDir,
      injectBundledNode: false,
      toolCallId: 'filter-timeout-note',
      timeout: 1_000,
      outputFilter: { patterns: ['ZZ_NOT_PRESENT'] },
    })

    expect(result).toMatchObject({ success: false, exitCode: null })
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Command timed out (1s)')
    expect(result.outputFilter).toMatchObject({ matchedLines: 0, totalLines: 2 })
  })

  test('propagates the final native executable exit code', async () => {
    await expect(
      executeUserExecCommand({
        command: 'cmd.exe /d /s /c "exit /b 9"',
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({ success: false, stdout: '', stderr: '', exitCode: 9 })
  })

  test('honors a successful PowerShell statement after a failed native command', async () => {
    await expect(
      executeUserExecCommand({
        command: 'cmd.exe /d /s /c "exit /b 7"; Write-Output "recovered"',
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({
      success: true,
      stdout: expect.stringMatching(/^recovered\r?\n$/),
      stderr: '',
      exitCode: 0,
    })
  })

  test('reports a terminating PowerShell error', async () => {
    const result = await executeUserExecCommand({
      command: "throw 'PS_THROW_PROBE'",
      cwd: workDir,
      injectBundledNode: true,
    })

    expect(result).toMatchObject({ success: false, stdout: '', exitCode: 1 })
    expect(result.stderr).toContain('PS_THROW_PROBE')
  })

  test('exposes the bundled Electron runtime as node when requested', async () => {
    const electronPath = path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe')
    expect(existsSync(electronPath)).toBe(true)
    const originalExecPath = process.execPath
    process.execPath = electronPath
    let result: Awaited<ReturnType<typeof executeUserExecCommand>>
    try {
      result = await executeUserExecCommand({
        command: 'node -e "process.stdout.write(process.execPath)"',
        cwd: workDir,
        injectBundledNode: true,
      })
    } finally {
      process.execPath = originalExecPath
    }

    expect(result).toMatchObject({ success: true, stderr: '', exitCode: 0 })
    expect(path.win32.normalize(result.stdout.trim()).toLowerCase()).toBe(
      path.win32.normalize(electronPath).toLowerCase()
    )
  })

  test('preserves a non-zero bundled node exit code', async () => {
    await expect(
      executeUserExecCommand({
        command: 'node -e "process.exit(11)"',
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({ success: false, stdout: '', stderr: '', exitCode: 11 })
  })

  test('allows a bundled node failure to be explicitly recovered', async () => {
    await expect(
      executeUserExecCommand({
        command: 'try { node -e "process.exit(11)" } catch { Write-Output "node recovered" }',
        cwd: workDir,
        injectBundledNode: true,
      })
    ).resolves.toMatchObject({
      success: true,
      stdout: expect.stringMatching(/^node recovered\r?\n$/),
      stderr: '',
      exitCode: 0,
    })
  })

  test('executes the multiline shim through the Windows PowerShell 5.1 fallback', async () => {
    const systemRoot = process.env.SystemRoot
    expect(systemRoot).toBeTruthy()
    const powershellExe = path.win32.join(
      systemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    )
    expect(existsSync(powershellExe)).toBe(true)

    const previousOverride = process.env.CHATBOX_POWERSHELL_PATH
    process.env.CHATBOX_POWERSHELL_PATH = powershellExe
    resetWindowsPowerShellResolutionCache()
    try {
      await expect(
        executeUserExecCommand({
          command: "Write-Output 'PS51_SHIM_STDOUT_中文'",
          cwd: workDir,
          injectBundledNode: true,
        })
      ).resolves.toMatchObject({
        success: true,
        stdout: expect.stringMatching(/^PS51_SHIM_STDOUT_中文\r?\n$/),
        stderr: '',
        exitCode: 0,
      })
    } finally {
      if (previousOverride === undefined) delete process.env.CHATBOX_POWERSHELL_PATH
      else process.env.CHATBOX_POWERSHELL_PATH = previousOverride
      resetWindowsPowerShellResolutionCache()
    }
  })
})
