import { Badge, Button, Code, Group, Paper, Stack, Text } from '@mantine/core'
import { IconAlertCircle, IconCheck, IconClockPause } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { rendererApplication } from '@/app/renderer-application'
import { runHistoryEnabled } from '@/stores/run-history'
import { type Run, type ToolExecution, type UnknownOutcomeReason, unknownToolExecutions } from '@/storage/RunLedger'

// Recovery for a run that stopped and needs the user. Two panels, used under the stopped reply in
// the chat and inside Run History: an Interrupted banner (Resume / Leave as is) and an Outcome
// unknown panel that lists each call whose effect is unknown, until the user has checked it.

export function unknownReasonText(reason: UnknownOutcomeReason | undefined, t: (text: string) => string) {
  switch (reason) {
    case 'result-invalid':
      return { label: t('Result unusable'), detail: t('The tool ran, but its result was malformed and was discarded.') }
    case 'result-too-large':
      return { label: t('Result too large'), detail: t('The tool ran, but its result was too large to keep.') }
    case 'not-serializable':
      return { label: t('Result not saved'), detail: t('The tool ran, but its result couldn’t be saved.') }
    case 'tool-error':
      return { label: t('Tool error'), detail: t('The tool reported an error and may have changed something before failing.') }
    default:
      return { label: t('Cut off by restart'), detail: t('Lumina closed while this was running.') }
  }
}

interface CallDetail { toolName?: string; args?: unknown }

// The ledger keeps tool names only. The exact arguments live in the reply's tool-call parts.
function useCallDetails(run: Run, toolCallIds: string[]) {
  const [details, setDetails] = useState<Map<string, CallDetail>>(new Map())
  const key = toolCallIds.join('\n')
  useEffect(() => {
    if (!run.replyId || toolCallIds.length === 0) return
    let current = true
    void rendererApplication.sessions.readSessionMessages({ sessionId: run.sessionId, messageIds: [run.replyId] }).then((source) => {
      const found = new Map<string, CallDetail>()
      for (const part of source?.messages.find(({ id }) => id === run.replyId)?.contentParts ?? []) {
        if (part.type === 'tool-call' && toolCallIds.includes(part.toolCallId)) {
          found.set(part.toolCallId, { toolName: part.toolName, args: part.args })
        }
      }
      if (current) setDetails(found)
    }).catch(() => {})
    return () => { current = false }
  }, [run.sessionId, run.replyId, key])
  return details
}

function toolNameFor(run: Run, toolCallId: string, detail?: CallDetail) {
  return run.events.findLast(({ admission }) => admission?.toolCallId === toolCallId)?.admission?.tool ?? detail?.toolName
}

export function InterruptedBanner({ run }: { run: Run }) {
  const { t } = useTranslation()
  const [resumable, setResumable] = useState(false)
  const [left, setLeft] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (run.status !== 'interrupted') return setResumable(false)
    let current = true
    // Shown only when resuming would be allowed: a settled reply, and no call with an unknown outcome.
    void import('@/stores/resume-interrupted-run').then(({ canResumeInterruptedRun }) => canResumeInterruptedRun(run))
      .then((allowed) => { if (current) setResumable(allowed) })
      .catch(() => { if (current) setResumable(false) })
    return () => { current = false }
  }, [run])
  if (left || !resumable) return null
  const lastStep = run.events.findLast(({ admission }) => admission?.outcome === 'allowed')?.admission?.tool
  return (
    <Paper withBorder p="sm" mt="xs" maw="100%" role="region" aria-label={t('Interrupted')}
      style={{ borderColor: 'var(--mantine-color-orange-3)', background: 'var(--mantine-color-orange-light)' }}>
      <Stack gap="xs">
        <Group gap={6}>
          <IconClockPause size={16} aria-hidden color="var(--mantine-color-orange-8)" />
          <Text size="sm" fw={600} c="orange.9">{t('Interrupted')}</Text>
        </Group>
        <Text size="sm">
          {t('Lumina closed while this run was working.')}{' '}
          {lastStep && <>{t('The last saved step was')} <Code>{lastStep}</Code>. </>}
          {t('Everything before it is kept.')}
        </Text>
        <Group>
          <Button size="xs" loading={busy} onClick={() => {
            setError(false)
            setBusy(true)
            void import('@/stores/resume-interrupted-run').then(({ resumeInterruptedRun }) => resumeInterruptedRun(run))
              .then((resumed) => { if (!resumed) setError(true) })
              .catch(() => setError(true)).finally(() => setBusy(false))
          }}>{t('Resume')}</Button>
          <Button size="xs" variant="default" disabled={busy} onClick={() => setLeft(true)}>{t('Leave as is')}</Button>
        </Group>
        {error && <Text size="xs" c="red" role="alert">{t('Could not resume the run.')}</Text>}
        <Text size="xs" c="dimmed">{t('Resume starts a new attempt linked to this one. Tools that already finished aren’t run again.')}</Text>
      </Stack>
    </Paper>
  )
}

export function OutcomeUnknownPanel({ run }: { run: Run }) {
  const { t } = useTranslation()
  // Rows stay listed after the user checks them, so "Checked" has somewhere to show.
  const [rows, setRows] = useState<ToolExecution[]>([])
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [left, setLeft] = useState(false)
  const [busy, setBusy] = useState<string>()
  const [resuming, setResuming] = useState(false)
  const [error, setError] = useState<'check' | 'resume'>()
  const unknown = unknownToolExecutions(run)
  useEffect(() => {
    setRows((current) => {
      const added = unknown.filter(({ toolCallId }) => !current.some((row) => row.toolCallId === toolCallId))
      return added.length > 0 ? [...current, ...added] : current
    })
  }, [run])
  const details = useCallDetails(run, rows.map(({ toolCallId }) => toolCallId))
  if (left || rows.length === 0 || (run.status !== 'interrupted' && run.status !== 'budget-exhausted')) return null
  const allChecked = rows.every(({ toolCallId }) => checked.has(toolCallId))
  const check = async (toolCallId: string) => {
    setError(undefined)
    setBusy(toolCallId)
    try {
      const { initializeRunLedger } = await import('@/stores/run-history')
      const ledger = await initializeRunLedger()
      if (!(await ledger.resolveUnknownOutcome(run.id, toolCallId))) throw new Error('Call is no longer unknown')
      setChecked((current) => new Set(current).add(toolCallId))
    } catch {
      setError('check')
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <Paper withBorder p="sm" mt="xs" maw="100%" role="region" aria-label={t('Outcome unknown')}
      style={{ borderColor: 'var(--mantine-color-red-3)', background: 'var(--mantine-color-red-light)' }}>
      <Stack gap="xs">
        <Group gap={6}>
          <IconAlertCircle size={16} aria-hidden color="var(--mantine-color-red-8)" />
          <Text size="sm" fw={600} c="red.9">{t('Outcome unknown: check before continuing')}</Text>
        </Group>
        <Text size="sm">{t('Lumina can’t tell whether the following finished. Lumina won’t run them again.')}</Text>
        {rows.map(({ toolCallId, reason }) => {
          const detail = details.get(toolCallId)
          const why = unknownReasonText(reason, t)
          const isChecked = checked.has(toolCallId)
          const name = toolNameFor(run, toolCallId, detail) ?? t('Unknown tool')
          return (
            <Paper key={toolCallId} withBorder p="xs" radius="md" bg="var(--mantine-color-body)">
              <Stack gap={6}>
                <Group gap="xs">
                  <Code fw={500}>{name}</Code>
                  {isChecked
                    ? <Badge color="gray" variant="light" tt="none" leftSection={<IconCheck size={12} aria-hidden />}>{t('Checked')}</Badge>
                    : <Badge color="red" variant="light" tt="none">{why.label}</Badge>}
                </Group>
                <Code block style={{ maxHeight: 160, overflow: 'auto', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                  {detail?.args === undefined ? t('Arguments unavailable') : JSON.stringify(detail.args, null, 2)}
                </Code>
                <Text size="xs" c="dimmed">{isChecked ? t('Marked as reviewed.') : why.detail}</Text>
                {!isChecked && (
                  <Group>
                    <Button size="xs" loading={busy === toolCallId} disabled={busy !== undefined && busy !== toolCallId}
                      onClick={() => void check(toolCallId)}>{t('I’ve checked, continue')}</Button>
                  </Group>
                )}
              </Stack>
            </Paper>
          )
        })}
        <Text size="xs" c="dimmed">
          {t('Look at what it touches, for example the remote or the files it writes, to see whether it went through. Then mark it as checked to let the run continue.')}
        </Text>
        {allChecked && <Text size="sm" role="status"><b>{t('Checked.')}</b> {t('Resume is available.')}</Text>}
        <Group>
          {run.status === 'interrupted' && (
            <Button size="xs" disabled={!allChecked || busy !== undefined} loading={resuming} onClick={() => {
              setError(undefined)
              setResuming(true)
              void import('@/stores/resume-interrupted-run').then(({ resumeInterruptedRun }) => resumeInterruptedRun(run))
                .then((resumed) => { if (!resumed) setError('resume') })
                .catch(() => setError('resume')).finally(() => setResuming(false))
            }}>{t('Resume')}</Button>
          )}
          <Button size="xs" variant="default" disabled={resuming} onClick={() => setLeft(true)}>{t('Leave stopped')}</Button>
        </Group>
        {error === 'check' && <Text size="xs" c="red" role="alert">{t('Could not mark the call as checked.')}</Text>}
        {error === 'resume' && <Text size="xs" c="red" role="alert">{t('Could not resume the run.')}</Text>}
      </Stack>
    </Paper>
  )
}

export function RunRecovery({ run }: { run: Run }) {
  return (
    <>
      <InterruptedBanner run={run} />
      <OutcomeUnknownPanel run={run} />
    </>
  )
}

// Resolves the run behind a reply and renders its recovery panels under the reply. It follows
// the ledger so the panels update as the user checks calls and resumes. No-op unless run history is enabled.
export function RunRecoveryForReply({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [run, setRun] = useState<Run>()
  useEffect(() => {
    if (!runHistoryEnabled) return
    let current = true
    let unsubscribe: (() => void) | undefined
    void import('@/stores/run-history').then(async ({ initializeRunLedger }) => {
      const ledger = await initializeRunLedger()
      const refresh = () => void ledger.findByReply(sessionId, messageId).then((found) => { if (current) setRun(found) }).catch(() => {})
      unsubscribe = ledger.subscribe(refresh)
      if (!current) return unsubscribe()
      refresh()
    }).catch(() => {})
    return () => {
      current = false
      unsubscribe?.()
    }
  }, [sessionId, messageId])
  if (!run) return null
  return <RunRecovery key={run.id} run={run} />
}
