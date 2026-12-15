import { mentionsBlockedSite } from '@shared/blocked-sites'
import { RunBudgetError } from '@/storage/RunBudget'
import { requiresCommandApproval } from '@shared/safety-lists'
import { getEffectiveToolSafetyLists } from './safety-policy-settings'
import { asSchema, type ToolSet } from 'ai'
import { parseChatboxCliInput } from '@/packages/chatbox-cli/parser'
import { isRunActive, type UnknownOutcomeReason } from '@/storage/RunLedger'
import { initializeRunLedger, runHistoryEnabled } from '@/stores/run-history'
import { classifyLocalRunCommand, classifyRunCommandReadOnly } from '@/packages/executor-judge/command-policy'
import { UserExecApprovalPausedError } from '@/packages/user-exec-approval'
import { ToolPolicyError, type ToolActionClass, type ToolAdmissionDecision } from '@shared/tool-admission'
import type { Message } from '@shared/types'
import { mentionsForbiddenToolEffect, mentionsProtectedToolResource, SHELL_NETWORK_WARNING, UNVERIFIABLE_EFFECTS_WARNING } from '@shared/unverifiable-tool-policy'
import { validatedToolSchema } from '@shared/validated-tool-schema'

const READ_TOOLS = new Set([
  'read_file', 'search_files', 'list_files', 'search_file', 'search_uploaded_files', 'read_uploaded_file',
  'web_search', 'parse_link', 'knowledge_base', 'list_session_attachments', 'query_session_attachment',
  'read_session_attachment_parents', 'load_skill', 'view_image', 'run_program',
])
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'save_memory', 'create_download'])
const UNVERIFIABLE_TOOLS = new Set(['run_command', 'code_execution', 'user_exec'])
const EXTERNAL_TOOLS = new Set(['forget_memory', 'delete_memory', 'install_skill', 'chatbox_cli'])

type AdmissionContext = {
  sessionId?: string
  replyId?: string
  source?: readonly Message[]
  autonomous?: boolean
  judge?: boolean
}

function classify(name: string, args: Record<string, unknown>): ToolActionClass | undefined {
  if (name === 'chatbox_cli') {
    try {
      const [domain, action] = parseChatboxCliInput(args as Parameters<typeof parseChatboxCliInput>[0]).argv.map((value) => value.toLowerCase())
      if (domain === 'image' && action === 'generate') return 'irreversible-external'
      if (domain === 'image' && ['status', 'history', 'models'].includes(action)) return 'read'
      if (['help', '--help', '-h', 'capabilities', 'version', 'status', 'whoami', 'quota', 'usage'].includes(domain)) return 'read'
      if (domain === 'account' && [undefined, 'status', 'license', 'quota'].includes(action)) return 'read'
      if (domain === 'settings' && ['list', 'get'].includes(action)) return 'read'
      if (domain === 'chats' && ['list', 'search', 'read'].includes(action)) return 'read'
      return
    } catch {
      return
    }
  }
  if (name === 'browser') {
    if (args.command === 'run') return 'unverifiable'
    if (args.command === 'upload') return 'irreversible-external'
    return 'read'
  }
  if (name === 'run_command' && typeof args.command === 'string' && classifyRunCommandReadOnly(args.command).allowed) return 'read'
  if (UNVERIFIABLE_TOOLS.has(name)) return 'unverifiable'
  if (EXTERNAL_TOOLS.has(name)) return 'irreversible-external'
  if (WRITE_TOOLS.has(name)) return 'reversible-write'
  if (READ_TOOLS.has(name)) return 'read'
}

/**
 * An interactive run with no limits that is marked completed while its own reply is still calling tools.
 * Its tool calls stay journaled and checked; only calls on interrupted, failed, canceled, expired or
 * budget-stopped runs are refused.
 */
function isFinishedInteractive(run: { status: string; origin?: string; limits?: object }) {
  return run.status === 'completed' && (run.origin ?? 'interactive') === 'interactive' && Object.keys(run.limits ?? {}).length === 0
}

function toolRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

async function validateToolValue(schema: ToolSet[string]['inputSchema'], value: unknown) {
  const contract = asSchema(schema)
  if (contract.validate) return contract.validate(value)
  const json = await contract.jsonSchema
  return validatedToolSchema({ ...json }).validate?.(value)
}

export function createToolAdmission(context: AdmissionContext) {
  const guarded = new WeakSet<object>()
  let identifiedRun: string | undefined
  let tainted = context.source?.some((message) => message.files?.length || message.links?.length) ?? false

  function wrap(name: string, tool: ToolSet[string], unclassified = false): ToolSet[string] {
    if (!runHistoryEnabled || guarded.has(tool) || !tool.execute) return tool
    const execute = tool.execute
    const wrapped: ToolSet[string] = {
      ...tool,
      async execute(input, options) {
        const ledger = await initializeRunLedger()
        const runs = await ledger.list()
        identifiedRun ??= runs.find((candidate) =>
          candidate.sessionId === context.sessionId && candidate.replyId !== undefined &&
          (context.replyId === undefined ? context.judge : candidate.replyId === context.replyId) &&
          (context.judge || isRunActive(candidate.status) || isFinishedInteractive(candidate))
        )?.id
        const run = runs.find((candidate) => candidate.id === identifiedRun)
        tainted ||= run?.events.some((event) => event.admission?.taints) ?? false

        let actionClass: ToolActionClass = 'unverifiable'
        const record = async (outcome: ToolAdmissionDecision['outcome'], reason?: string, pausedExecution = false) => {
          if (identifiedRun) await ledger.recordAdmission(identifiedRun, {
            tool: name.slice(0, 128), toolCallId: options.toolCallId, actionClass, outcome, reason,
          }, pausedExecution)
        }
        const deny = async (reason: string) => {
          await record('denied', reason)
          throw new ToolPolicyError(reason)
        }
        if (!run || (!context.judge && !isRunActive(run.status) && !isFinishedInteractive(run))) {
          const facts = run
            ? `status=${run.status},origin=${run.origin ?? 'interactive'},limits=${Object.keys(run.limits ?? {}).join('+') || 'none'},replyId=${run.replyId ?? 'unlinked'},contextReplyId=${context.replyId ?? 'none'}`
            : `no matching run (session=${context.sessionId ?? 'none'},replyId=${context.replyId ?? 'none'},sessionRuns=${runs.filter((candidate) => candidate.sessionId === context.sessionId).map((candidate) => `${candidate.status}:${candidate.replyId ?? 'unlinked'}`).join(',') || 'none'})`
          return deny(`This tool requires a tracked active run. (${facts})`)
        }
        const validation = await validateToolValue(tool.inputSchema, input).catch(() => undefined)
        if (!validation?.success) return deny('Invalid tool arguments. The tool was not executed.')

        const args = toolRecord(validation.value)
        const command = args.command ?? args.code
        const source = typeof args.code === 'string' ? args.code : command
        const networkInput = unclassified || ['browser', 'parse_link', 'web_search', 'run_command', 'code_execution', 'user_exec', 'run_program', 'chatbox_cli', 'install_skill'].includes(name)
        const safety = networkInput ? await getEffectiveToolSafetyLists() : undefined
        if (safety && mentionsBlockedSite(typeof source === 'string' ? source + '\n' + JSON.stringify(args) : JSON.stringify(args), safety.blockedSites)) {
          return deny('blocked site')
        }
        if (unclassified) return deny('This remote tool has no reviewed action policy.')
        const classified = classify(name, args)
        if (!classified) return deny('This tool has no reviewed action policy.')
        actionClass = name === 'run_command' && typeof command === 'string' && safety &&
          requiresCommandApproval(command, safety.alwaysAskCommands) ? 'unverifiable' : classified
        const approved = (options as typeof options & { approved?: boolean }).approved === true
        if (typeof source === 'string' && safety && mentionsProtectedToolResource(source, safety.protectedFolders)) {
          return deny('protected tool location')
        }
        if ((actionClass === 'unverifiable' || name === 'run_command') && name !== 'browser') {
          if (typeof command !== 'string' || mentionsForbiddenToolEffect(command)) {
            return deny('The command references a protected resource or prohibited action.')
          }
        }
        if (context.judge && actionClass !== 'read') return deny('The Judge has read-only tool access.')
        if (actionClass === 'unverifiable' && (context.autonomous || run.origin === 'autonomous' || run.origin === 'scheduled')) {
          return deny('Unverifiable tools are unavailable to unattended runs.')
        }
        // Local test, typecheck, lint and git add/commit commands never reach the network, so reading
        // untrusted content does not make them unverifiable. Commands on the user's always-ask list do not qualify.
        const localOnly = name === 'run_command' && typeof command === 'string' && !!safety &&
          !requiresCommandApproval(command, safety.alwaysAskCommands) && classifyLocalRunCommand(command).allowed
        if (tainted && actionClass === 'unverifiable' && name !== 'browser' && !localOnly) {
          return deny('This command cannot verify outbound destinations after reading untrusted content.')
        }
        // The current browser upload and external tool contracts do not bind the ultimate destination.
        // A file picker or opaque CLI argument cannot stand in for an approved network destination.
        if (actionClass === 'irreversible-external' && !((name === 'chatbox_cli' && !tainted) || (name === 'browser' && args.command === 'upload'))) {
          return deny('This action has no deterministically verified destination and approval contract.')
        }
        if (actionClass === 'unverifiable' && ['code_execution', 'user_exec'].includes(name) && !approved) {
          await record('approval-required', 'Explicit approval is required for this command.')
          throw new UserExecApprovalPausedError(options.toolCallId, String(command), `${UNVERIFIABLE_EFFECTS_WARNING}\n\n${SHELL_NETWORK_WARNING}`)
        }
        const readsUntrusted = actionClass === 'read' && name !== 'run_program'
        if (approved) await record('approved')
        // Tool implementations with their own preflight pause still record a distinct approval
        // outcome below. Mark a potential external read before invoking it so failure/restart
        // cannot accidentally clear provenance.
        const reservation = await ledger.reserveTool(run.id, {
          tool: name.slice(0, 128), toolCallId: options.toolCallId, actionClass, outcome: 'allowed', taints: readsUntrusted,
        }, { allowFinishedInteractive: context.judge || isFinishedInteractive(run), resumeApproved: approved })
        if (!reservation.allowed) {
          const error = new RunBudgetError(reservation.reason)
          await record('denied', error.message)
          throw error
        }
        tainted ||= readsUntrusted
        const deadline = reservation.remainingMs === undefined ? undefined : AbortSignal.timeout(reservation.remainingMs)
        const abortSignal = deadline && options.abortSignal ? AbortSignal.any([deadline, options.abortSignal]) : deadline ?? options.abortSignal
        try {
          const trackedOptions = { ...options, abortSignal, checkpointRunId: run.id }
          const result = await execute(validation.value, trackedOptions)
          // The tool ran, so its effect is unknown: record that durably before refusing the result.
          const denyUnknown = async (reason: UnknownOutcomeReason, message: string) => {
            await ledger.markOutcomeUnknown(run.id, options.toolCallId, reason)
            return deny(message)
          }
          let serialized: string | undefined
          try { serialized = JSON.stringify(result) } catch {
            return denyUnknown('not-serializable', 'Tool result could not be serialized. Execution may already have had effects.')
          }
          if (serialized !== undefined && serialized.length > 2_000_000) {
            return denyUnknown('result-too-large', 'Tool result exceeded the allowed size. Execution may already have had effects.')
          }
          let completedResult = result
          if ('outputSchema' in tool && tool.outputSchema) {
            const output = await validateToolValue(tool.outputSchema, result)
            if (!output?.success) return denyUnknown('result-invalid', 'Invalid tool result. Execution may already have had effects.')
            completedResult = output.value
          }
          if (!(await ledger.completeTool(run.id, options.toolCallId))) {
            throw new ToolPolicyError('Outcome unknown')
          }
          if (deadline?.aborted) {
            await ledger.checkBudget(run.id)
            deadline.throwIfAborted()
          }
          return completedResult
        } catch (error) {
          const approvalPause = error instanceof Error && error.name.endsWith('ApprovalPausedError')
          // Move the call out of `intent`. Both calls only act on `intent`, so a call that
          // denyUnknown already marked is left as it is. A failed read has no effect to worry about.
          if (!approvalPause) {
            if (actionClass === 'read') await ledger.completeTool(run.id, options.toolCallId)
            else await ledger.markOutcomeUnknown(run.id, options.toolCallId, 'tool-error')
          }
          if (deadline?.aborted) await ledger.checkBudget(run.id)
          if (approvalPause) {
            await record('approval-required', 'The tool is waiting for explicit approval.', true)
          } else {
            await record('denied', error instanceof ToolPolicyError ? error.message : 'The executor refused or failed. Check the tool result for details.')
          }
          throw error
        }
      },
    }
    guarded.add(wrapped)
    return wrapped
  }

  return {
    wrap,
    tools(tools: ToolSet, unclassified = false): ToolSet {
      if (!runHistoryEnabled) return tools
      return Object.fromEntries(Object.entries(tools).flatMap(([name, tool]) =>
        tool.execute ? [[name, wrap(name, tool, unclassified)]] : []
      ))
    },
  }
}
