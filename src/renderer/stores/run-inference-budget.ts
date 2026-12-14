import { asSchema } from 'ai'
import { getRegistryModelMeta } from '@shared/model-registry/enrich'
import type { ChatInferenceBudget } from '@shared/models/types'
import { subscriptionProviderId } from '@shared/oauth/chatgpt-subscription-shared'
import { estimateTokens } from '@shared/token-estimation/tokenizer'
import { RunBudgetError } from '@/storage/RunBudget'
import type { Run } from '@/storage/RunLedger'
import { isLoopbackApiHost } from '@/packages/chatbox-cli/local-image-provider'
import { initializeRunLedger, runHistoryEnabled } from './run-history'

export async function createRunInferenceBudget(
  sessionId: string,
  replyId: string,
  provider: string,
  modelId: string,
  apiHost?: string
): Promise<ChatInferenceBudget | undefined> {
  if (!runHistoryEnabled) return
  const ledger = await initializeRunLedger()
  const run = await ledger.findByReply(sessionId, replyId)
  if (!run || (run.status !== 'canceled' && !run.budgetStop && run.finishedAt !== undefined && Object.keys(run.limits ?? {}).length === 0)) return
  return bindBudget(ledger, run, provider, modelId, apiHost)
}

export async function createRelatedRunInferenceBudget(
  sessionId: string,
  provider: string,
  modelId: string,
  apiHost: string | undefined,
  related: { replyId?: string; userMessageIds?: readonly string[] } = {}
): Promise<ChatInferenceBudget | undefined> {
  if (!runHistoryEnabled) return
  const ledger = await initializeRunLedger()
  const run = related.replyId ? await ledger.findByReply(sessionId, related.replyId)
    : (await ledger.list()).find((entry) => entry.sessionId === sessionId &&
        (related.userMessageIds ? related.userMessageIds.includes(entry.userMessageId) : entry.status === 'running'))
  if (!run || (!run.budgetStop && run.finishedAt !== undefined && Object.keys(run.limits ?? {}).length === 0)) return
  return bindBudget(ledger, run, provider, modelId, apiHost)
}

function bindBudget(
  ledger: Awaited<ReturnType<typeof initializeRunLedger>>,
  run: Run,
  provider: string,
  modelId: string,
  apiHost?: string
): ChatInferenceBudget {
  const metadata = getRegistryModelMeta(provider, modelId)
  const local = provider === 'ollama' || isLoopbackApiHost(apiHost)
  const subscription = provider === subscriptionProviderId
  const unmetered = local || subscription
  const inputRate = metadata?.costInput
  const outputRate = metadata?.costOutput
  const meter = subscription ? 'subscription' : local ? 'local'
    : inputRate === 0 && outputRate === 0 ? 'unmetered'
      : inputRate !== undefined && outputRate !== undefined ? 'priced' : 'unknown'
  const price = (input: number | undefined, output: number | undefined) => {
    if (unmetered) return 0
    if (input === undefined || output === undefined || inputRate === undefined || outputRate === undefined) return
    return Math.ceil(input * inputRate + output * outputRate)
  }
  const controller = new AbortController()
  let deadline: ReturnType<typeof setTimeout> | undefined
  let pending: string | undefined
  let unsubscribe: (() => void) | undefined
  return {
    signal: controller.signal,
    disableUnreservedRetries: Object.keys(run.limits ?? {}).length > 0,
    defaultMaxOutputTokens: run.limits?.tokens === undefined && run.limits?.costMicros === undefined
      ? undefined : metadata?.maxOutput ?? 4096,
    async reserve(request) {
      if (pending) throw new Error('The prior inference request is still unreconciled.')
      const tools = await Promise.all(Object.entries(request.tools).map(async ([name, tool]) => ({
        name, description: tool.description, schema: await asSchema(tool.inputSchema).jsonSchema,
      })))
      const input = estimateTokens(JSON.stringify({ messages: request.modelMessages, system: request.callSettings.system, tools }),
        { provider, modelId })
      const output = request.callSettings.maxOutputTokens ?? metadata?.maxOutput ?? 4096
      const requestId = crypto.randomUUID()
      const decision = await ledger.reserveInference(run.id, requestId, { tokens: input + output, costMicros: price(input, output) }, meter)
      if (!decision.allowed) throw new RunBudgetError(decision.reason)
      pending = requestId
      if (!unsubscribe && Object.keys(run.limits ?? {}).length > 0) {
        unsubscribe = ledger.subscribe(() => {
          void ledger.get(run.id).then((current) => {
            if (current?.budgetStop && !controller.signal.aborted) controller.abort(new RunBudgetError(current.budgetStop))
          }).catch(() => {})
        })
      }
      if (deadline === undefined && decision.remainingMs !== undefined) {
        const armDeadline = (remainingMs: number) => {
          deadline = setTimeout(() => {
            void ledger.checkBudget(run.id).then((available) => {
              if (!available.allowed) controller.abort(new RunBudgetError(available.reason))
              else if (!controller.signal.aborted && available.remainingMs !== undefined) armDeadline(available.remainingMs)
            }).catch((error) => controller.abort(error))
          }, Math.min(remainingMs, 2 ** 31 - 1))
        }
        armDeadline(decision.remainingMs)
      }
    },
    async reconcile(usage) {
      const id = pending
      pending = undefined
      if (!id) return
      const input = usage.inputTokens
      const output = usage.outputTokens
      const tokens = usage.totalTokens ?? (input !== undefined && output !== undefined ? input + output : undefined)
      await ledger.reconcileInference(run.id, id, { tokens, costMicros: price(input, output) })
      const decision = await ledger.checkBudget(run.id)
      if (!decision.allowed) controller.abort(new RunBudgetError(decision.reason))
    },
    async close() {
      unsubscribe?.()
      if (deadline !== undefined) clearTimeout(deadline)
      if (controller.signal.aborted) await ledger.checkBudget(run.id)
      if (pending) await ledger.reconcileInference(run.id, pending, {}, true)
    },
  }
}
