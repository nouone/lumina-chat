/**
 * Live harness (opt-in): drives the REAL JudgeSessionController against the
 * real Lamina engine as BOTH Executor and Judge.
 *
 * Enabled only with RUN_EJ_LIVE_LAMINA=1 (same convention as the model-provider
 * live suite); the default test sweep skips it. The harness controls the whole
 * workflow itself: no Wao local-API (8087) traffic, no renderer UI, no session
 * store. External state touched: Lamina inference requests on localhost:8080
 * and its read-only monitor (/api/requests) plus the Lamina conversation
 * registry file (read-only).
 *
 * Verifies, per the Phase 3 acceptance list:
 *   1. separate inference requests for Executor and Judge,
 *   2. conversation identity stability across the review,
 *   3. no unintended conversation creation (Lamina monitor + registry diff),
 *   4. accurate per-role Executor/Judge token accounting,
 *   5. the Judge PTC surface is read-only (structural; the PTC exec bridge is
 *      Electron-only, so live Judge runs text-only, the controller's
 *      documented off-desktop fallback).
 */

import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import type { ModelMessage, ToolSet } from 'ai'
import { JudgeSessionController, type JudgePartUpdate } from './judge-session'
import { buildJudgeToolset } from './judge-tools'

const LIVE = process.env.RUN_EJ_LIVE_LAMINA === '1'
const LAMINA = process.env.EJ_LAMINA_BASE ?? 'http://localhost:8080'
const MODEL_ID = process.env.EJ_LAMINA_MODEL ?? 'AnyModel'
const REPORT_PATH =
  process.env.EJ_LIVE_REPORT ??
  'C:/Users/nou1/AppData/Local/Temp/chatbox-sandbox/0572a517/ej-live-report.json'

interface RequestLogEntry {
  role: 'executor' | 'judge'
  seq: number
  startedAtMs: number
  sentLabel: string | undefined
  conversationCacheKey: boolean | undefined
  sessionIdPassed: string | undefined
  messageCount: number
  roles: string[]
  firstContentSnippet: string
  usage: { input?: number; output?: number; total?: number } | undefined
  responseSnippet: string
}

const requestLog: RequestLogEntry[] = []

/**
 * Minimal ModelInterface that talks to Lamina's OpenAI-compatible endpoint
 * exactly the way the app's transport does regarding conversation identity:
 * a label is sent only when the call site provides one (the transport reads
 * options.conversationLabel first, then the conversationCacheKey/sessionId
 * pairing).
 */
class LaminaLiveModel {
  constructor(private readonly role: 'executor' | 'judge') {}

  isSupportVision(): boolean {
    return false
  }

  isSupportSystemMessage(): boolean {
    return true
  }

  async *chatStream(messages: ModelMessage[], options: Record<string, unknown>): AsyncGenerator<ModelStreamPart> {
    const signal = options.signal as AbortSignal | undefined
    const body: Record<string, unknown> = { model: MODEL_ID, messages, stream: false }
    // Mirror the transport's identity rules: caller-provided label wins; the
    // session id only rides when conversationCacheKey is explicitly true.
    const label = options.conversationLabel
    const cacheKey = options.conversationCacheKey
    const sessionId = options.sessionId as string | undefined
    const sentLabel =
      typeof label === 'string' && label ? label : cacheKey === true && sessionId ? sessionId : undefined
    if (sentLabel) body.lamina_conversation_id = sentLabel

    const entry: RequestLogEntry = {
      role: this.role,
      seq: requestLog.length + 1,
      startedAtMs: Date.now(),
      sentLabel,
      conversationCacheKey: cacheKey as boolean | undefined,
      sessionIdPassed: sessionId,
      messageCount: messages.length,
      roles: messages.map((m) => m.role),
      firstContentSnippet: snippet(messages[0]),
      usage: undefined,
      responseSnippet: '',
    }
    requestLog.push(entry)

    const res = await fetch(`${LAMINA}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      throw new Error(`Lamina HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
    }
    const text = json.choices?.[0]?.message?.content ?? ''
    entry.responseSnippet = text.slice(0, 200)
    if (json.usage) {
      entry.usage = {
        input: json.usage.prompt_tokens,
        output: json.usage.completion_tokens,
        total: json.usage.total_tokens,
      }
    }
    yield { type: 'text-delta', text } as ModelStreamPart
    yield {
      type: 'finish',
      finishReason: json.choices?.[0]?.finish_reason ?? 'stop',
      usage: json.usage
        ? {
            inputTokens: json.usage.prompt_tokens,
            outputTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens,
          }
        : undefined,
    } as unknown as ModelStreamPart
  }
}

function snippet(message: ModelMessage | undefined): string {
  if (!message) return ''
  const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  return (content ?? '').slice(0, 120)
}

interface MonitorEntry {
  id: string
  path: string
  started_at: number
  conversation: string
  state: string
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

async function fetchMonitor(): Promise<MonitorEntry[]> {
  const res = await fetch(`${LAMINA}/api/requests`)
  if (!res.ok) throw new Error(`monitor HTTP ${res.status}`)
  const json = (await res.json()) as { requests: MonitorEntry[] }
  return json.requests
}

function readConversationIds(): string[] {
  const file = path.join(process.env.LOCALAPPDATA ?? '', 'Lamina', 'conversation-ids.json')
  try {
    return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>)
  } catch {
    return []
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return predicate()
}

describe.skipIf(!LIVE)('live Lamina Executor-Judge supervised review (harness-driven)', () => {
  it(
    'rejection -> approval -> correction -> final verdict, with identity and accounting checks',
    async () => {
      const base = await fetchMonitor()
      const t0Sec = Date.now() / 1000 - 1
      const idsBefore = new Set(readConversationIds())

      const executor = new LaminaLiveModel('executor') as unknown as ModelInterface
      const judge = new LaminaLiveModel('judge') as unknown as ModelInterface
      const controller = new JudgeSessionController()
      controller.setSessionSettings({})
      // Capture the run's termination cleanup: the same call shape
      // conversationCacheSync.deleteRunConversation uses (the advertised
      // delete route, addressed with the run label as-is). Node sends no
      // Origin, which is how the control routes admit a client (see the
      // conversation-cache package's composition root).
      let deletionStatus: number | undefined
      let deletedLabel: string | undefined
      controller.setDeps({
        createExecutor: async () => executor,
        createJudge: async () => ({ model: judge, label: `live:${MODEL_ID}` }),
        deleteRunConversation: async (_sessionId, label) => {
          deletedLabel = label
          const res = await fetch(`${LAMINA}/api/cache-delete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hash: label }),
          })
          deletionStatus = res.status
        },
        // No PTC exec bridge outside Electron: the controller's documented
        // text-only Judge fallback applies for this run.
      })

      const updates: JudgePartUpdate[] = []
      const runPromise = controller.review({
        sessionId: 'ej-live-harness',
        taskText:
          'Compute 17 multiplied by 24. Reply with ONLY a JSON object {"answer": <integer>} where <integer> is the product. The JSON object must be the entire response.',
        // Deliberately wrong work product so cycle 1 must be rejected.
        executorText: '{"answer": 401}',
        mode: 'supervised',
        maxCycles: 2,
        onPartUpdate: (update) => updates.push(update),
      })

      const gateSeen = await waitFor(
        () => updates.some((u) => u.status === 'awaiting_approval'),
        180000
      )
      const gateUpdate = updates.filter((u) => u.status === 'awaiting_approval').at(-1)
      expect(gateSeen, 'supervised gate must fire before the correction cycle').toBe(true)
      expect(gateUpdate?.issues?.length ?? 0, 'gate must carry the Judge issues').toBeGreaterThan(0)
      expect(controller.approve(), 'harness approves the pending correction').toBe(true)

      const recordOrNull = await runPromise
      expect(recordOrNull, 'the review run completed').not.toBeNull()
      const record = recordOrNull!

      // Let the engine finish registering/flushing monitor entries.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const after = await fetchMonitor()
      const idsAfter = readConversationIds()
      const newMonitor = after.filter(
        (r) => r.path === '/v1/chat/completions' && r.started_at >= t0Sec && base.every((b) => b.id !== r.id)
      )
      const newConversations = [...new Set(newMonitor.map((r) => r.conversation))]
      const newRegistryIds = idsAfter.filter((id) => !idsBefore.has(id))

      // (1) Separate inference requests: one Judge call per review, one Executor
      // call for the correction; every request is its own HTTP record.
      const executorCalls = requestLog.filter((r) => r.role === 'executor')
      const judgeCalls = requestLog.filter((r) => r.role === 'judge')
      expect(judgeCalls.length, 'Judge reviews once per cycle').toBeGreaterThanOrEqual(2)
      expect(executorCalls.length, 'Executor runs the correction cycle').toBeGreaterThanOrEqual(1)
      expect(newMonitor.length, 'each side call is a separate inference request').toBeGreaterThanOrEqual(
        executorCalls.length + judgeCalls.length
      )
      // Judge context carries its own system prompt; Executor context does not.
      expect(judgeCalls.every((c) => c.roles.includes('system')), 'Judge gets the system message').toBe(true)

      // (2)+(3) Conversation identity: every side request must carry the same
      // run-scoped label, and the review must create exactly one conversation.
      const labelsSeen = [...new Set(requestLog.map((r) => r.sentLabel))]
      expect(labelsSeen, 'every side request carries one stable label').toHaveLength(1)
      expect(labelsSeen[0], 'label is the 8-character run-scoped ej id').toMatch(/^ej[0-9a-z]{6}$/)
      expect(newConversations, 'one conversation per review run').toHaveLength(1)
      // An 8-character label IS its own canonical engine id (Lamina's own-id
      // convention), so every request of the run lands on the label itself.
      expect(newConversations[0], 'the conversation is the run label').toBe(labelsSeen[0])
      // No registry entry: the canonical-id ledger only records labels longer
      // than 8 characters.
      expect(newRegistryIds, 'the registry gains nothing for an 8-char label').toHaveLength(0)

      // (6) Termination cleanup: the detached deletion fired, carried the run
      // label, and the engine accepted it.
      expect(deletedLabel, 'termination cleanup carried the run label').toBe(labelsSeen[0])
      expect(deletionStatus, 'the engine accepted the deletion').toBeGreaterThanOrEqual(200)
      expect(deletionStatus!).toBeLessThan(300)

      const report = {
        runStatus: record.status,
        cycles: record.cycles.map((c) => ({
          cycle: c.cycle,
          verdict: c.verdict?.status ?? null,
          issues: c.verdict?.issues ?? [],
          summary: c.verdict?.summary,
          executorUsage: c.executorUsage,
          judgeUsage: c.judgeUsage,
        })),
        finalVerdict: record.cycles.at(-1)?.verdict ?? null,
        gateIssues: gateUpdate?.issues ?? [],
        executorUsage: record.executorUsage,
        judgeUsage: record.judgeUsage,
        requestLog: requestLog.map((r) => ({
          role: r.role,
          seq: r.seq,
          sentLabel: r.sentLabel ?? null,
          conversationCacheKey: r.conversationCacheKey ?? null,
          sessionIdPassed: r.sessionIdPassed ?? null,
          messageCount: r.messageCount,
          usage: r.usage ?? null,
          responseSnippet: r.responseSnippet,
        })),
        newMonitorRequests: newMonitor.map((r) => ({
          id: r.id,
          conversation: r.conversation,
          usage: r.usage,
        })),
        distinctConversationsCreated: newConversations,
        conversationStableAcrossRun: newConversations.length === 1,
        newRegistryConversations: newRegistryIds,
        runCleanup: { deletedLabel: deletedLabel ?? null, deletionStatus: deletionStatus ?? null },
      }

      // (4) Token accounting: the run record must equal the sum of the actual
      // per-role request usage, with no cross-role contamination.
      const sum = (entries: RequestLogEntry[], key: 'input' | 'output' | 'total') =>
        entries.reduce((acc, e) => acc + (e.usage?.[key] ?? 0), 0)
      const judgeTotal = sum(judgeCalls, 'total')
      const executorTotal = sum(executorCalls, 'total')
      expect(record.judgeUsage.totalTokens ?? 0, 'Judge usage equals Judge request usage').toBe(judgeTotal)
      expect(record.executorUsage.totalTokens ?? 0, 'Executor usage equals Executor request usage').toBe(
        executorTotal
      )
      expect(judgeTotal, 'Judge actually consumed tokens').toBeGreaterThan(0)
      expect(executorTotal, 'Executor actually consumed tokens').toBeGreaterThan(0)

      // (5) Judge PTC surface: exactly one read-only tool, no run_command.
      const judgeToolset = buildJudgeToolset({
        context: {
          exec: async () => {
            throw new Error('PTC exec must not run in the harness')
          },
          attach: async () => {
            throw new Error('PTC attach must not run in the harness')
          },
          onBridgeRequest: () => () => {},
          sendBridgeResponse: () => {},
          sendBridgeResume: () => {},
        },
        tools: {
          read_file: {
            description: 'stub',
            execute: async () => ({ content: '' }),
          } as unknown as ToolSet[string],
          search_files: {
            description: 'stub',
            execute: async () => ({ results: [] }),
          } as unknown as ToolSet[string],
        },
        classifyRunCommand: () => ({ allowed: false }),
      })
      expect(Object.keys(judgeToolset.tools), 'Judge PTC exposes exactly run_program').toEqual(['run_program'])
      expect(judgeToolset.description).toContain('read-only')

      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2))

      // Workflow assertions: rejection in cycle 1, correction in cycle 2.
      expect(record.cycles[0]?.verdict?.status, 'cycle 1 must be rejected').toBe('needs_correction')
      // The text-only live Judge has no PTC bridge, so the fail-closed rule
      // downgrades any pass verdict to 'unverified'; max_cycles stays valid.
      expect(['pass', 'unverified', 'max_cycles'], 'run reaches a final verdict').toContain(record.status)
      expect(record.cycles.length, 'correction cycle ran after approval').toBeGreaterThanOrEqual(2)
      const correctionRequest = executorCalls.find((c) =>
        c.firstContentSnippet.includes('answer') || c.messageCount > 2
      )
      expect(correctionRequest, 'Executor correction call exists').toBeDefined()
    },
    300000
  )
})