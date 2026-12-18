// Slice 7f pass 3: real main-host executors behind the approval service seam.
// These call the main sandbox manager, file-mutations and the user-exec runner
// directly (no preload IPC).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const { logger, profile } = vi.hoisted(() => ({
  profile: { path: '' },
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => profile.path, getAppPath: () => process.cwd() },
  utilityProcess: { fork: vi.fn() },
}))
vi.mock('./util', () => ({
  getLogger: () => logger,
}))

import {
  executeMainHostTool,
  mainHostCheckFileVersion,
  mainHostFileMutationAdmission,
  mainHostFileUsesSandbox,
} from './main-host-tool-executor'
import { resetAllSessions, resolveSandboxWorkingDir } from './sandbox/manager'

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex')

describe('main-host tool executor', () => {
  let root: string
  let granted: string
  let hostDir: string
  let sessionId: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'lumina-main-tools-'))
    granted = path.join(root, 'granted')
    hostDir = path.join(root, 'host')
    mkdirSync(granted)
    mkdirSync(hostDir)
    profile.path = path.join(root, 'profile')
    mkdirSync(profile.path)
    sessionId = randomUUID()
  })

  afterEach(() => {
    resetAllSessions()
    rmSync(root, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  const baseInput = (toolName: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    sessionId,
    runId: 'run-1',
    replyMessageId: 'reply-1',
    toolCallId: `call-${randomUUID()}`,
    toolName,
    args,
    workingDirectory: granted,
    workingDirectories: [granted],
    approvalMode: 'smart' as const,
    ...extra,
  })

  test('writes, reads, lists and edits a sandbox-routed file through the real sandbox manager', async () => {
    expect(mainHostFileUsesSandbox(sessionId, 'note.txt', [granted])).toBe(true)
    const written = await executeMainHostTool(baseInput('write_file', { file_path: 'note.txt', content: 'hello\nworld\n' }))
    expect(written).toMatchObject({ success: true, file_path: 'note.txt' })
    const sandboxRoot = resolveSandboxWorkingDir(sessionId)
    if (!sandboxRoot) throw new Error('Missing sandbox root')
    expect(readFileSync(path.join(sandboxRoot, 'note.txt'), 'utf8')).toBe('hello\nworld\n')

    const read = await executeMainHostTool(baseInput('read_file', { file_path: 'note.txt' }))
    expect(read).toMatchObject({ success: true, content: 'hello\nworld' })

    const listed = await executeMainHostTool(baseInput('list_files', { path: '.' }))
    expect(listed).toMatchObject({ content: expect.stringContaining('note.txt') })

    const version = sha256('hello\nworld\n')
    const edited = await executeMainHostTool(
      baseInput(
        'edit_file',
        { file_path: 'note.txt', edits: [{ old_text: 'world', new_text: 'there' }] },
        {
          uiPayload: {
            type: 'file_mutation_approval',
            title: 'Edit file: note.txt',
            preview: '',
            editPreview: { version },
          },
        }
      )
    )
    expect(edited).toMatchObject({ success: true, file_path: 'note.txt' })
    expect(readFileSync(path.join(sandboxRoot, 'note.txt'), 'utf8')).toBe('hello\nthere\n')
  })

  test('rejects an overlap edit whose previewed content version drifted', async () => {
    await executeMainHostTool(baseInput('write_file', { file_path: 'note.txt', content: 'original\n' }))
    const staleVersion = sha256('stale\n')
    const result = await executeMainHostTool(
      baseInput(
        'edit_file',
        { file_path: 'note.txt', edits: [{ old_text: 'original', new_text: 'changed' }] },
        {
          uiPayload: {
            type: 'file_mutation_approval',
            title: 'Edit file: note.txt',
            preview: '',
            editPreview: { version: staleVersion },
          },
        }
      )
    )
    expect(result).toMatchObject({ success: false, errorCode: 'STALE_CONTENT' })
    const sandboxRoot = resolveSandboxWorkingDir(sessionId)
    expect(readFileSync(path.join(sandboxRoot!, 'note.txt'), 'utf8')).toBe('original\n')
  })

  test('host writes outside the granted directories need approval; full access and granted paths do not', async () => {
    const hostFile = path.join(hostDir, 'host.txt')
    const admission = await mainHostFileMutationAdmission({
      sessionId,
      toolName: 'write_file',
      args: { file_path: hostFile, content: 'one\ntwo' },
      workingDirectory: hostDir,
      workingDirectories: [granted],
      approvalMode: 'smart',
    })
    expect(admission).toMatchObject({
      status: 'approval-required',
      payload: {
        type: 'file_mutation_approval',
        title: `Write file: ${hostFile}`,
        stats: { mode: 'write', addedLines: 2, removedLines: 0 },
      },
    })
    const fullAccess = await mainHostFileMutationAdmission({
      sessionId,
      toolName: 'write_file',
      args: { file_path: hostFile, content: 'one' },
      workingDirectory: hostDir,
      workingDirectories: [granted],
      approvalMode: 'full_access',
    })
    expect(fullAccess).toEqual({ status: 'allowed' })
    const grantedPath = await mainHostFileMutationAdmission({
      sessionId,
      toolName: 'write_file',
      args: { file_path: path.join(granted, 'ok.txt'), content: 'ok' },
      workingDirectory: granted,
      workingDirectories: [granted],
      approvalMode: 'smart',
    })
    expect(grantedPath).toEqual({ status: 'allowed' })
    // Approved host write executes directly on the host filesystem.
    const written = await executeMainHostTool(
      baseInput('write_file', { file_path: hostFile, content: 'host content\n' })
    )
    expect(written).toMatchObject({ success: true })
    expect(readFileSync(hostFile, 'utf8')).toBe('host content\n')
  })

  test('host edit approval binds the previewed content version and denies after drift', async () => {
    const hostFile = path.join(hostDir, 'edit.txt')
    await writeFile(hostFile, 'alpha\nbeta\n', 'utf8')
    const admission = await mainHostFileMutationAdmission({
      sessionId,
      toolName: 'edit_file',
      args: { file_path: hostFile, edits: [{ old_text: 'beta', new_text: 'gamma' }] },
      workingDirectory: hostDir,
      workingDirectories: [granted],
      approvalMode: 'smart',
    })
    if (admission.status !== 'approval-required') throw new Error('Expected approval-required')
    expect(admission.payload).toMatchObject({
      type: 'file_mutation_approval',
      title: `Edit file: ${hostFile}`,
      editPreview: { version: sha256('alpha\nbeta\n') },
      stats: { mode: 'edit', edits: 1, addedLines: 1, removedLines: 1 },
    })
    const version =
      admission.payload.type === 'file_mutation_approval' ? (admission.payload.editPreview?.version ?? '') : ''
    expect(await mainHostCheckFileVersion({ filePath: hostFile, workingDirectory: hostDir, version })).toBe(true)
    // External change after the preview invalidates the binding.
    await writeFile(hostFile, 'alpha\nbeta\nexternal\n', 'utf8')
    expect(await mainHostCheckFileVersion({ filePath: hostFile, workingDirectory: hostDir, version })).toBe(false)
    // The approved call with the drifted preview version refuses to apply.
    const refused = await executeMainHostTool(
      baseInput(
        'edit_file',
        { file_path: hostFile, edits: [{ old_text: 'beta', new_text: 'gamma' }] },
        { uiPayload: admission.payload }
      )
    )
    expect(refused).toMatchObject({ success: false, errorCode: 'STALE_CONTENT' })
    expect(readFileSync(hostFile, 'utf8')).toBe('alpha\nbeta\nexternal\n')
  })

  test('runs an approved host command through the user-exec runner', async () => {
    const command = process.platform === 'win32' ? "Write-Output 'host-ok'" : 'printf host-ok'
    const result = await executeMainHostTool(
      baseInput('run_command', { command }, { workingDirectory: granted })
    )
    expect(result).toMatchObject({ success: true, sandboxed: false })
    expect((result as { stdout: string }).stdout).toContain('host-ok')
  }, 30_000)

  test('runs a sandbox-first command on non-Windows hosts', async () => {
    if (process.platform === 'win32') return
    const result = await executeMainHostTool(baseInput('run_command', { command: 'echo sandbox-ok' }))
    expect(result).toMatchObject({ success: true, sandboxed: true })
    expect((result as { stdout: string }).stdout).toContain('sandbox-ok')
  }, 30_000)

  test('aborting a run_command kills the process tree and reports Canceled by user', async () => {
    const pidFile = path.join(granted, 'abort-pid.txt')
    const quotedPidFile = `'${pidFile.replaceAll("'", "''")}'`
    const command =
      process.platform === 'win32'
        ? `Set-Content -Path ${quotedPidFile} -Value $PID; Start-Sleep -Seconds 30`
        : `echo $$ > ${quotedPidFile} && sleep 30`
    const controller = new AbortController()
    const execution = executeMainHostTool(
      baseInput('run_command', { command }, { approvalMode: 'full_access', signal: controller.signal })
    )
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 })
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    const abortAt = Date.now()
    controller.abort()
    await expect(execution).resolves.toMatchObject({
      success: false,
      cancelled: true,
      error: 'Canceled by user',
    })
    expect(Date.now() - abortAt).toBeLessThan(5_000)
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 })
  }, 30_000)

  test('runs attachment retrieval through the RAG seam with the session ids', async () => {
    const query = vi.fn(async () => [{ parentId: 3 }])
    const readParents = vi.fn(async () => [{ id: 3 }])
    const options = {
      attachmentRag: () => ({
        attachmentIds: () => [7, 8],
        getAttachments: async () => [{ id: 7 }],
        query,
        readParents,
        rerankModel: () => 'test-provider:rerank-model',
      }),
    }
    const listed = await executeMainHostTool(baseInput('list_session_attachments', {}), options)
    expect(listed).toEqual([{ id: 7 }])
    const hits = await executeMainHostTool(baseInput('query_session_attachment', { query: 'terms', limit: 4 }), options)
    expect(hits).toEqual([{ parentId: 3 }])
    expect(query).toHaveBeenCalledWith({
      attachmentIds: [7, 8],
      query: 'terms',
      plan: {
        recallTopK: 20,
        finalTopK: 4,
        rerank: { enabled: true, model: 'test-provider:rerank-model' },
      },
    })
    const parents = await executeMainHostTool(baseInput('read_session_attachment_parents', { parentIds: [3] }), options)
    expect(parents).toEqual([{ id: 3 }])
    expect(readParents).toHaveBeenCalledWith({ parentIds: [3], attachmentIds: [7, 8] })
  })

  test('refuses attachment retrieval when the session references no attachments', async () => {
    const result = await executeMainHostTool(
      baseInput('list_session_attachments', {}),
      {
        attachmentRag: () => ({
          attachmentIds: () => [],
          getAttachments: async () => [],
          query: async () => [],
          readParents: async () => [],
        }),
      }
    )
    expect(result).toMatchObject({ error: expect.stringContaining('No large uploaded attachments') })
  })

  test('delivers a sandbox file through the artifact-store seam', async () => {
    const persist = vi.fn(async () => ({ success: true, artifactPath: path.join(granted, 'report.html') }))
    const result = await executeMainHostTool(
      baseInput('create_download', { file_path: '/home/user/report.html', display_name: 'Report' }),
      { sandboxCode: () => ({ persist }) }
    )
    expect(result).toMatchObject({
      downloadable: true,
      file_path: path.join(granted, 'report.html'),
      display_name: 'Report',
      provider_type: 'local',
    })
    // Phantom-home paths map into the sandbox working directory before persisting.
    expect(persist).toHaveBeenCalledWith({
      sandboxPath: 'report.html',
      sessionId,
      displayName: 'Report',
    })
  })

  test('rejects an uploaded-file virtual path for a download', async () => {
    const persist = vi.fn(async () => ({ success: true, artifactPath: 'x' }))
    const result = await executeMainHostTool(
      baseInput('create_download', { file_path: '/__chatbox__/files/abc', display_name: 'Copy' }),
      { sandboxCode: () => ({ persist }) }
    )
    expect(result).toMatchObject({ error: expect.stringContaining('uploaded-file read_file tool') })
    expect(persist).not.toHaveBeenCalled()
  })
})
