import type { MessageContentParts } from '@shared/types'
import { Badge, Button, Flex, Stack, Text } from '@mantine/core'
import { IconAlertTriangle, IconCheck, IconChevronDown, IconGavel, IconLoader2 } from '@tabler/icons-react'
import { type FC, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJudgeSessionController } from '@/packages/executor-judge/judge-session'
import { mainBasicChatClient } from '@/packages/basic-chat-run-client'
import type { BasicChatJudgeAnswerAction } from '@shared/basic-chat-judge'
import { ScalableIcon } from '../common/ScalableIcon'

export type MessageExecutorJudgePart = Extract<MessageContentParts[number], { type: 'executor-judge' }>

export interface ExecutorJudgePartUIProps {
  part: MessageExecutorJudgePart
  sessionId: string
}

const STATUS_META: Record<
  MessageExecutorJudgePart['status'],
  { color: string; labelKey: string; icon: 'check' | 'warn' | 'run' }
> = {
  running: { color: 'chatbox-brand', labelKey: 'Reviewing', icon: 'run' },
  awaiting_approval: { color: 'yellow', labelKey: 'Waiting for approval', icon: 'warn' },
  pass: { color: 'green', labelKey: 'Approved', icon: 'check' },
  unverified: { color: 'yellow', labelKey: 'Unverified', icon: 'warn' },
  max_cycles: { color: 'orange', labelKey: 'Cycle limit reached', icon: 'warn' },
  stopped_by_user: { color: 'gray', labelKey: 'Stopped', icon: 'warn' },
  cancelled: { color: 'gray', labelKey: 'Cancelled', icon: 'warn' },
  judge_limit: { color: 'red', labelKey: 'Judge limit reached', icon: 'warn' },
  judge_error: { color: 'red', labelKey: 'Judge failed', icon: 'warn' },
  invalid: { color: 'red', labelKey: 'Invalid verdict', icon: 'warn' },
}

interface UsageLike {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cachedInputTokens?: number
  uncachedInputTokens?: number
  currentContextTokens?: number
  steps?: number
  /** Subset of outputTokens: shown alongside, never summed with it. */
  reasoningTokens?: number
}

interface TimingLike {
  wallMs?: number
  enginePromptMs?: number
  engineDecodeMs?: number
}

/** True only when the usage record actually carries a measured number. */
function hasUsageNumbers(usage?: UsageLike): usage is UsageLike {
  return !!usage && [usage.inputTokens, usage.outputTokens, usage.totalTokens].some((value) => typeof value === 'number')
}

function formatDuration(ms: number): string {
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60000)
  const seconds = Math.round((ms % 60000) / 1000)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/** Compact token count for the footer: 70651 -> 70.7k, 1234567 -> 1.2m. */
function formatCompactTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens)
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`
  return `${(tokens / 1_000_000).toFixed(1)}m`
}

/**
 * One role's accounting line. The five quantities stay distinct:
 * cumulative input (the loop sum), generated output, the current context
 * (last step's prompt, shown only when it differs from a multi-step sum),
 * the cached/uncached split (shown only when the cache served anything),
 * and the step count. Duration is the role's measured wall time.
 */
function formatRoleUsage(usage: UsageLike | undefined, timing?: TimingLike): string {
  if (!usage) return '—'
  const bits = [`${formatCompactTokens(usage.inputTokens ?? 0)} in / ${formatCompactTokens(usage.outputTokens ?? 0)} out`]
  // Reasoning tokens are a subset of the output count, so they ride in
  // parentheses-style as their own bit instead of an extra additive number.
  if (typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0) {
    bits.push(`${formatCompactTokens(usage.reasoningTokens)} reasoning`)
  }
  if (typeof usage.steps === 'number' && usage.steps > 1 && typeof usage.currentContextTokens === 'number') {
    bits.push(`${usage.steps} steps, ctx ${formatCompactTokens(usage.currentContextTokens)}`)
  }
  if (typeof usage.cachedInputTokens === 'number' && usage.cachedInputTokens > 0) {
    const uncached =
      typeof usage.uncachedInputTokens === 'number'
        ? usage.uncachedInputTokens
        : Math.max(0, (usage.inputTokens ?? 0) - usage.cachedInputTokens)
    bits.push(`${formatCompactTokens(usage.cachedInputTokens)} cached / ${formatCompactTokens(uncached)} uncached`)
  }
  if (typeof timing?.wallMs === 'number' && timing.wallMs > 0) {
    bits.push(formatDuration(timing.wallMs))
  }
  return bits.join(' · ')
}

export function formatUsage(
  part: MessageExecutorJudgePart,
  t: (key: string) => string
): string | null {
  // An empty usage record ({} from an unaccounted run) must render nothing,
  // not a misleading "0 in / 0 out".
  const executor = hasUsageNumbers(part.executorUsage) ? part.executorUsage : undefined
  const judge = hasUsageNumbers(part.judgeUsage) ? part.judgeUsage : undefined
  if (!executor && !judge) return null
  const model = part.judgeModel?.trim()
  // The Judge's effective reasoning effort, when it ran with reasoning
  // control: makes the run's actual thinking setting visible in the footer.
  const effort = part.judgeReasoningEffort
  const suffix = [model, effort ? `${t('effort')}: ${effort}` : undefined].filter(Boolean).join(' · ')
  return `${t('Executor')}: ${formatRoleUsage(executor, part.executorTiming)}  ·  ${t('Judge')}: ${formatRoleUsage(judge, part.judgeTiming)}${suffix ? ` (${suffix})` : ''}`
}

/**
 * Timeline card for one Executor-Judge review run. Distinct from Executor
 * activity: gavel icon, review status, findings, iteration count and the two
 * models' token usage on separate lines. Supervised runs expose the approval
 * controls; running runs expose pause/resume/cancel.
 */
export const ExecutorJudgePartUI: FC<ExecutorJudgePartUIProps> = ({ part, sessionId }) => {
  const { t } = useTranslation()
  const meta = STATUS_META[part.status] ?? STATUS_META.running
  const controller = getJudgeSessionController(sessionId)
  // Flag on (main-host service): controls send identifiers only to the service.
  const service = mainBasicChatClient()
  const [servicePaused, setServicePaused] = useState(false)
  const isActive = part.status === 'running' || part.status === 'awaiting_approval'
  const sendCommand = (action: BasicChatJudgeAnswerAction) => {
    if (service && part.reviewId) {
      if (action === 'pause') setServicePaused(true)
      if (action === 'resume') setServicePaused(false)
      void service
        .judgeAnswer({ sessionId, reviewId: part.reviewId, action })
        .catch(() => setServicePaused(false))
      return
    }
    switch (action) {
      case 'approve':
        controller.approve()
        break
      case 'reject':
        controller.reject()
        break
      case 'pause':
        controller.pause()
        break
      case 'resume':
        controller.resume()
        break
      case 'cancel':
        controller.cancel()
        break
      default:
        break
    }
  }
  const findings = part.issues ?? []
  // Detailed findings stay collapsed behind a concise verdict line, except
  // while the run waits for an approval decision: the user needs to see WHY
  // before approving. An explicit toggle overrides the default either way.
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null)
  const expanded = expandedOverride ?? (part.status === 'awaiting_approval' && findings.length > 0)
  // Detailed technical evidence lives in its own expandable section, separate
  // from the findings: the verdict line and findings stay scannable, the
  // evidence is one click away.
  const evidence = part.evidence ?? []
  const [evidenceExpanded, setEvidenceExpanded] = useState(false)
  // Minor and informational findings: reported for visibility, never blocking.
  // Same collapsed-by-default treatment as the evidence section.
  const notes = part.notes ?? []
  const [notesExpanded, setNotesExpanded] = useState(false)

  return (
    <Flex data-testid={`executor-judge-card-${part.runId}`} className="mb-1 w-full">
      <Flex
        className="w-full max-w-[760px] bg-chatbox-background-secondary border border-solid border-chatbox-border-primary rounded-lg shadow-sm overflow-hidden"
        align="stretch"
      >
        <div className="w-1 shrink-0" style={{ background: `var(--mantine-color-${meta.color}-6)` }} />
        <Stack gap={3} px={10} py={6} className="min-w-0 flex-1">
          <Flex align="center" gap="xs" wrap="wrap">
            <ScalableIcon icon={IconGavel} size={15} className="flex-none text-chatbox-tint-secondary" />
            <Text size="sm" fw={600} c="chatbox-primary">
              {t('Executor–Judge Review')}
            </Text>
            <Badge size="xs" variant="light" color={meta.color === 'gray' ? 'gray' : meta.color}>
              {meta.icon === 'run' && isActive ? (
                <ScalableIcon icon={IconLoader2} size={11} className="mr-1 animate-spin" />
              ) : meta.icon === 'check' ? (
                <IconCheck size={11} className="mr-1" />
              ) : (
                <IconAlertTriangle size={11} className="mr-1" />
              )}
              {t(meta.labelKey)}
            </Badge>
            <Text size="xs" c="chatbox-tertiary">
              {t('{{cycle}}/{{max}} cycle(s) · {{mode}}', {
                cycle: part.cycle,
                max: part.maxCycles,
                mode: t(part.mode),
              })}
            </Text>
          </Flex>

          {/* Concise verdict summary; detailed findings expand on demand. */}
          {part.summary && (
            <Text size="xs" c="chatbox-secondary" className="break-words [overflow-wrap:anywhere]">
              {part.summary}
            </Text>
          )}
          {findings.length > 0 && (
            <Flex align="center" gap="xs" wrap="wrap">
              <Text size="xs" c="chatbox-secondary">
                {t('{{count}} finding(s)', { count: findings.length })}
              </Text>
              <Button
                size="compact-xs"
                variant="subtle"
                data-testid={`judge-findings-toggle-${part.runId}`}
                onClick={() => setExpandedOverride(!expanded)}
              >
                <ScalableIcon
                  icon={IconChevronDown}
                  size={11}
                  className={`mr-1 transition-transform ${expanded ? 'rotate-180' : ''}`}
                />
                {expanded ? t('Hide details') : t('Show details')}
              </Button>
            </Flex>
          )}
          {expanded && findings.length > 0 && (
            <Stack gap={1} data-testid={`judge-findings-${part.runId}`}>
              {findings.map((issue, index) => (
                <Text key={index} size="xs" c="chatbox-secondary" className="break-words [overflow-wrap:anywhere]">
                  • {issue}
                </Text>
              ))}
            </Stack>
          )}
          {notes.length > 0 && (
            <Flex align="center" gap="xs" wrap="wrap">
              <Text size="xs" c="chatbox-tertiary">
                {t('{{count}} minor/informational finding(s)', { count: notes.length })}
              </Text>
              <Button
                size="compact-xs"
                variant="subtle"
                data-testid={`judge-notes-toggle-${part.runId}`}
                onClick={() => setNotesExpanded(!notesExpanded)}
              >
                <ScalableIcon
                  icon={IconChevronDown}
                  size={11}
                  className={`mr-1 transition-transform ${notesExpanded ? 'rotate-180' : ''}`}
                />
                {notesExpanded ? t('Hide notes') : t('Show notes')}
              </Button>
            </Flex>
          )}
          {notesExpanded && notes.length > 0 && (
            <Stack gap={1} data-testid={`judge-notes-${part.runId}`}>
              {notes.map((note, index) => (
                <Text key={index} size="xs" c="chatbox-tertiary" className="break-words [overflow-wrap:anywhere]">
                  • {note}
                </Text>
              ))}
            </Stack>
          )}
          {evidence.length > 0 && (
            <Flex align="center" gap="xs" wrap="wrap">
              <Text size="xs" c="chatbox-tertiary">
                {t('{{count}} evidence item(s)', { count: evidence.length })}
              </Text>
              <Button
                size="compact-xs"
                variant="subtle"
                data-testid={`judge-evidence-toggle-${part.runId}`}
                onClick={() => setEvidenceExpanded(!evidenceExpanded)}
              >
                <ScalableIcon
                  icon={IconChevronDown}
                  size={11}
                  className={`mr-1 transition-transform ${evidenceExpanded ? 'rotate-180' : ''}`}
                />
                {evidenceExpanded ? t('Hide evidence') : t('Show evidence')}
              </Button>
            </Flex>
          )}
          {evidenceExpanded && evidence.length > 0 && (
            <Stack gap={1} data-testid={`judge-evidence-${part.runId}`}>
              {evidence.map((item, index) => (
                <Text key={index} size="xs" c="chatbox-tertiary" className="break-words [overflow-wrap:anywhere]">
                  • {item}
                </Text>
              ))}
            </Stack>
          )}
          {part.error && (
            <Text size="xs" c="chatbox-error" className="break-words [overflow-wrap:anywhere]">
              {part.error}
            </Text>
          )}

          <Flex align="center" gap="sm" wrap="wrap" justify="space-between">
            <Text size="xs" c="chatbox-tertiary" className="min-w-0 truncate">
              {formatUsage(part, t) ?? ''}
            </Text>
            <Flex gap="xs">
              {part.status === 'awaiting_approval' && (
                <>
                  <Button
                    size="compact-xs"
                    variant="light"
                    data-testid={`judge-approve-${part.runId}`}
                    onClick={() => sendCommand('approve')}
                  >
                    {t('Approve corrections')}
                  </Button>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="gray"
                    data-testid={`judge-reject-${part.runId}`}
                    onClick={() => sendCommand('reject')}
                  >
                    {t('Stop review')}
                  </Button>
                </>
              )}
              {part.status === 'running' && (
                <>
                  {(service && part.reviewId ? servicePaused : controller.isPaused) ? (
                    <Button size="compact-xs" variant="subtle" onClick={() => sendCommand('resume')}>
                      {t('Resume')}
                    </Button>
                  ) : (
                    <Button size="compact-xs" variant="subtle" onClick={() => sendCommand('pause')}>
                      {t('Pause')}
                    </Button>
                  )}
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    data-testid={`judge-cancel-${part.runId}`}
                    onClick={() => sendCommand('cancel')}
                  >
                    {t('Cancel')}
                  </Button>
                </>
              )}
            </Flex>
          </Flex>
        </Stack>
      </Flex>
    </Flex>
  )
}