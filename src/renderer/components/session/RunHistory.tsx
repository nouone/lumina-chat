import { Badge, Button, Group, Loader, Modal, Paper, SimpleGrid, Stack, Text } from '@mantine/core'
import { IconArrowLeft, IconCheck, IconClockPause, IconPointFilled, IconX } from '@tabler/icons-react'
import { defaultParseSearch, defaultStringifySearch, useRouter, useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SchedulerStatus } from '@shared/inference/local-scheduler'
import { getMessageText } from '@shared/utils/message'
import { rendererApplication } from '@/app/renderer-application'
import { useSessionPresentation } from '@/hooks/useSessionPresentation'
import { getSessionRequestHandle, getSessionRequestStatus } from '@/packages/inference-scheduling'
import { budgetStopText, sumInference } from '@/storage/RunBudget'
import { countAdmittedRunCalls, getActiveRunElapsed, isRunActive, type Run, type RunEventKind, type RunStatus } from '@/storage/RunLedger'
import { cancelTrackedRun, initializeRunLedger } from '@/stores/run-history'
import { BudgetContinuation } from './BudgetContinuation'
import { RunRecovery } from './RunRecovery'
import { RunFileChanges } from './RunFileChanges'

const labels: Record<RunEventKind, string> = {
  running: 'Running',
  waiting: 'Waiting for tool confirmation',
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled',
  interrupted: 'Interrupted',
  'budget-exhausted': 'Budget exhausted',
  expired: 'Expired',
  'reply-linked': 'Reply linked',
  'browser-request-blocked': 'Browser request blocked',
  'tool-admission': 'Tool admission',
  'inference-reserved': 'Inference reserved',
  'inference-reconciled': 'Inference reconciled',
  'budget-extended': 'Budget extended',
}

const styles = {
  running: { color: 'blue', icon: null },
  waiting: { color: 'yellow', icon: IconClockPause },
  completed: { color: 'green', icon: IconCheck },
  failed: { color: 'red', icon: IconX },
  canceled: { color: 'gray', icon: IconX },
  interrupted: { color: 'orange', icon: IconClockPause },
  'budget-exhausted': { color: 'orange', icon: IconClockPause },
  expired: { color: 'gray', icon: IconClockPause },
  'reply-linked': { color: 'gray', icon: IconPointFilled },
  'browser-request-blocked': { color: 'red', icon: IconX },
  'tool-admission': { color: 'blue', icon: IconPointFilled },
  'inference-reserved': { color: 'gray', icon: IconPointFilled },
  'inference-reconciled': { color: 'gray', icon: IconPointFilled },
  'budget-extended': { color: 'blue', icon: IconPointFilled },
} satisfies Record<RunEventKind, { color: string; icon: typeof IconCheck | null }>

// live=false (timeline/history rows) never animates: a logged 'running' event is a record
// of a moment that already passed, not something happening now. Only the current, top-level
// status badge (live=true, the default) should spin while a run is genuinely still running.
function RunStatusLabel({ state, live = true }: { state: RunEventKind; live?: boolean }) {
  const { t } = useTranslation()
  const { color, icon: Icon } = styles[state]
  const spinning = !Icon && live
  return (
    <Badge
      color={color}
      variant="light"
      size="md"
      tt="none"
      leftSection={
        Icon ? <Icon size={13} aria-hidden /> : spinning
          ? <Loader size={11} color={color} aria-hidden />
          : <IconPointFilled size={13} aria-hidden />
      }
    >
      {t(labels[state])}
    </Badge>
  )
}

function useRunDuration(run?: Run) {
  const [now, setNow] = useState(Date.now)
  const active = run?.status === 'running'
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active, run?.id])
  if (!run) return ''
  const seconds = Math.floor(getActiveRunElapsed(run, now) / 1000)
  return isRunActive(run.status) || seconds >= 60
    ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    : `${seconds}s`
}

// Live provider-wait status for a session's current interactive request.
// Polled (the scheduler has no change events); only meaningful while the
// request is still queued, since running/done carry nothing to show.
function useProviderWaitStatus(sessionId: string | undefined): SchedulerStatus | undefined {
  const [status, setStatus] = useState<SchedulerStatus>()
  useEffect(() => {
    if (!sessionId) {
      setStatus(undefined)
      return
    }
    const read = () => {
      const current = getSessionRequestStatus(sessionId)
      setStatus(current?.state === 'queued' ? current : undefined)
    }
    read()
    const timer = setInterval(read, 1000)
    return () => clearInterval(timer)
  }, [sessionId])
  return status
}

function ProviderWaitBadge({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const status = useProviderWaitStatus(sessionId)
  if (!status) return null
  return (
    <Badge color="orange" variant="light" size="md" tt="none" role="status"
      leftSection={<IconClockPause size={13} aria-hidden />}>
      {status.providerName
        ? t('Waiting — {{provider}} busy', { provider: status.providerName })
        : t('Waiting for provider')}
      {status.queuePosition != null && ` · ${t('position {{n}}', { n: status.queuePosition })}`}
    </Badge>
  )
}

function ProviderWaitCancelButton({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const status = useProviderWaitStatus(sessionId)
  if (!status) return null
  return (
    <Button size="compact-xs" variant="subtle" onClick={() => getSessionRequestHandle(sessionId)?.cancel()}>
      {t('Cancel')}
    </Button>
  )
}

// Fuller status, for the Run History detail view (vs. the compact header badge).
function ProviderWaitDetail({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const status = useProviderWaitStatus(sessionId)
  if (!status) return null
  return (
    <Paper withBorder p="sm" radius="md">
      <Stack gap={4}>
        <Group gap="xs">
          <ProviderWaitBadge sessionId={sessionId} />
        </Group>
        <Text size="xs" c="dimmed">
          {status.queuePosition != null
            ? t('Queued behind other work on the same provider; position {{n}} in line.', { n: status.queuePosition })
            : t('Queued; waiting for the provider to free a slot.')}
        </Text>
      </Stack>
    </Paper>
  )
}

export function useRuns(enabled = true) {
  const [state, setState] = useState<{ runs?: Run[]; error?: boolean }>({})
  useEffect(() => {
    if (!enabled) return
    let live = true
    let unsubscribe: (() => void) | undefined
    let revision = 0
    void initializeRunLedger().then((store) => {
      if (!live) return
      function refresh() {
        const request = ++revision
        void store.list().then((runs) => {
          if (live && request === revision) setState({ runs })
        }).catch(() => {
          if (live && request === revision) setState({ error: true })
        })
      }
      unsubscribe = store.subscribe(refresh)
      refresh()
    }).catch(() => {
      if (live) setState({ error: true })
    })
    return () => {
      live = false
      unsubscribe?.()
    }
  }, [enabled])
  return state
}

export function useRunHistoryNavigation() {
  const { history } = useRouter()
  return (run?: string) => {
    const { pathname, search, hash } = history.location
    const next = defaultStringifySearch({ ...defaultParseSearch(search), runHistory: run })
    history.push(`${pathname}${next}${hash}`)
  }
}

export function RunHeader({ run, onView }: { run?: Run; onView: (id: string) => void }) {
  const { t } = useTranslation()
  const duration = useRunDuration(run)
  if (!run) return null
  const active = isRunActive(run.status)
  return (
    <Group px="sm" py={4} gap="xs">
      <span role="status"><RunStatusLabel state={run.status} /></span>
      <Text size="sm" c="dimmed" aria-hidden>·</Text>
      <Text size="sm" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>{duration}</Text>
      {active && <NearestRunLimit run={run} />}
      {active && <ProviderWaitBadge sessionId={run.sessionId} />}
      {run.budgetStop && <Text size="xs" c="orange">{t(budgetStopText[run.budgetStop])}</Text>}
      {active && run.replyId && Object.keys(run.limits ?? {}).length > 0 && <CancelRunButton run={run} />}
      {active && <ProviderWaitCancelButton sessionId={run.sessionId} />}
      {!active && (
        <>
          <Text size="sm" c="dimmed" aria-hidden>·</Text>
          <Button size="compact-xs" variant="subtle" onClick={() => onView(run.id)}>{t('View run')}</Button>
        </>
      )}
    </Group>
  )
}

export function ChatRunHeader({ sessionId }: { sessionId: string }) {
  const { runs } = useRuns()
  const navigate = useRunHistoryNavigation()
  const run = runs?.find((item) => item.sessionId === sessionId && isRunActive(item.status))
    ?? runs?.find((item) => item.sessionId === sessionId)
  return <RunHeader run={run} onView={navigate} />
}

function NearestRunLimit({ run }: { run: Run }) {
  const { t } = useTranslation()
  const limits = run.limits
  if (!limits) return null
  const totals = sumInference(run.inference ?? [])
  const enabled = [
    { limit: limits.activeMs, used: getActiveRunElapsed(run, Date.now()), label: t('Active time') },
    { limit: limits.toolCalls, used: countAdmittedRunCalls(run), label: t('Tool calls') },
    { limit: limits.tokens, used: totals.tokens, label: t('Tokens') },
    { limit: limits.costMicros, used: totals.costMicros, label: t('Priced spend') },
  ].flatMap(({ limit, used, label }) => limit === undefined ? [] : [{ label, fraction: limit === 0 ? 1 : used / limit }])
    .sort((a, b) => b.fraction - a.fraction)
  const nearest = enabled[0]
  if (!nearest) return null
  return <Text size="xs" c={nearest.fraction >= 0.8 ? 'orange' : 'dimmed'}>
    {t('{{limit}} {{percent}}%', { limit: nearest.label, percent: Math.round(nearest.fraction * 100) })}
  </Text>
}

function CancelRunButton({ run }: { run: Run }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  return <Group gap="xs">
    <Button size="compact-xs" variant="subtle" loading={busy} onClick={() => {
      setError(false)
      setBusy(true)
      void cancelTrackedRun(run).catch(() => setError(true)).finally(() => setBusy(false))
    }}>{t('Cancel run')}</Button>
    {error && <Text size="xs" c="red" role="alert">{t('Could not cancel the run.')}</Text>}
  </Group>
}

const detailRetentionMs = 90 * 24 * 60 * 60 * 1000

function RunDetail({ run, onOpenChat }: { run: Run; onOpenChat?: (sessionId: string) => void }) {
  const { t } = useTranslation()
  const { header, isFetching } = useSessionPresentation(run.sessionId)
  const duration = useRunDuration(run)
  const usage = run.usage
  const totals = sumInference(run.inference ?? [])
  const limits = run.limits ?? {}
  const sources = [...new Set(run.inference?.map((request) => request.source ?? 'reserved'))].join(', ')
  const subscriptionRequests = run.inference?.filter(({ meter }) => meter === 'subscription').length ?? 0
  const gpuEstimateMs = (run.inference ?? []).reduce((total, request) => total +
    (request.meter === 'local' && request.startedAt !== undefined && request.finishedAt !== undefined
      ? Math.max(0, request.finishedAt - request.startedAt) : 0), 0)
  const number = (value: number | undefined) => value === undefined ? '—' : value.toLocaleString()
  const cards = [
    { label: t('Active time'), value: duration },
    { label: t('Admitted tool calls'), value: countAdmittedRunCalls(run).toLocaleString() },
    { label: t('Model'), value: run.model ?? t('Unavailable') },
    { label: t('Started'), value: new Date(run.startedAt).toLocaleString() },
  ]
  if (usage && (usage.totalTokens !== undefined || usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
    cards.push({
      label: t('Token usage'),
      value: usage.totalTokens === undefined
        ? t('{{input}} in · {{output}} out', { input: number(usage.inputTokens), output: number(usage.outputTokens) })
        : number(usage.totalTokens),
    })
  }
  return (
    <>
      <Group justify="space-between">
        <Group gap="xs">
          <RunStatusLabel state={run.status} />
          <Text fw={600}>{header?.name || (isFetching ? t('Loading chat…') : t('Chat unavailable'))}</Text>
        </Group>
        {isRunActive(run.status) && run.replyId && <CancelRunButton run={run} />}
        {isRunActive(run.status) && <ProviderWaitCancelButton sessionId={run.sessionId} />}
        {header && onOpenChat && (
          <Button size="compact-sm" variant="subtle" onClick={() => onOpenChat(run.sessionId)}>{t('Open in chat')}</Button>
        )}
      </Group>
      <SimpleGrid cols={{ base: 1, xs: 3 }} spacing="xs">
        {cards.map(({ label, value }) => (
          <Paper key={label} withBorder p="sm" radius="md">
            <Text size="xs" c="dimmed">{label}</Text>
            <Text size="sm" fw={600}>{value}</Text>
          </Paper>
        ))}
      </SimpleGrid>
      {isRunActive(run.status) && <ProviderWaitDetail sessionId={run.sessionId} />}
      {Object.keys(limits).length === 0 ? (
        <Text size="xs" c="dimmed">{t('No hard task budget for interactive runs.')}</Text>
      ) : (
        <Stack gap={3}>
          {limits.activeMs !== undefined && <Text size="xs">{t('Active time limit {{seconds}} s', { seconds: limits.activeMs / 1000 })}</Text>}
          {limits.toolCalls !== undefined && <Text size="xs">{t('Tool calls {{used}} / {{limit}}', { used: countAdmittedRunCalls(run), limit: limits.toolCalls })}</Text>}
          {limits.tokens !== undefined && <Text size="xs">{t('Tokens {{used}} / {{limit}}', { used: totals.tokens, limit: limits.tokens })}</Text>}
          {limits.costMicros !== undefined && <Text size="xs">{t('Spend {{used}} / {{limit}} USD', { used: (totals.costMicros / 1e6).toFixed(2), limit: (limits.costMicros / 1e6).toFixed(2) })}</Text>}
        </Stack>
      )}
      {subscriptionRequests > 0 && <Text size="xs">{t('Subscription requests {{count}}', { count: subscriptionRequests })}</Text>}
      {gpuEstimateMs > 0 && <Text size="xs">{t('GPU reservation estimate {{seconds}} s', { seconds: (gpuEstimateMs / 1000).toFixed(1) })}</Text>}
      {sources && <Text size="xs" c="dimmed">{t('Inference usage sources {{sources}}', { sources })}</Text>}
      <RunFileChanges runId={run.id} active={isRunActive(run.status)} />
      {run.status === 'budget-exhausted' && <BudgetContinuation key={run.id} run={run} />}
      <RunRecovery key={`recovery-${run.id}`} run={run} />
      {run.finishedAt !== undefined && Date.now() - run.finishedAt >= detailRetentionMs ? (
        <Text size="sm">{t('Detailed events are available for 90 days. This is the run summary.')}</Text>
      ) : (
        <Stack gap="xs">
          <Text fw={600}>{t('Timeline')}</Text>
          <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {run.events.map((event) => (
              <li key={event.sequence} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingBlock: 5 }}>
                <IconPointFilled size={14} color="var(--mantine-color-dimmed)" aria-hidden />
                <RunStatusLabel state={event.kind} live={false} />
                {event.admission && <Text size="xs">{event.admission.tool} · {event.admission.outcome} {event.admission.reason}</Text>}
                {event.blockedRequest && <Text size="xs">{event.blockedRequest.method} {event.blockedRequest.origin} · {event.blockedRequest.reason}</Text>}
                <Text component="time" dateTime={new Date(event.at).toISOString()} size="xs" c="dimmed"
                  style={{ marginInlineStart: 'auto', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                  {new Date(event.at).toLocaleTimeString()}
                </Text>
              </li>
            ))}
          </ol>
        </Stack>
      )}
    </>
  )
}

function RunHistoryRow({ run, onSelect }: { run: Run; onSelect: (id: string) => void }) {
  const { t } = useTranslation()
  const { sessionId, userMessageId } = run
  const { header, isFetching } = useSessionPresentation(sessionId)
  const [prompt, setPrompt] = useState<string>()
  useEffect(() => {
    let current = true
    void rendererApplication.sessions.readSessionMessages({ sessionId, messageIds: [userMessageId] }).then((source) => {
      const message = source?.messages.find(({ id, role }) => id === userMessageId && role === 'user')
      if (current && message) {
        setPrompt(getMessageText(message, false, false).trim().split(/[\r\n]/, 1)[0].trim())
      }
    }).catch(() => {})
    return () => { current = false }
  }, [sessionId, userMessageId])

  const denied = new Set<string>()
  const approved = new Set<string>()
  for (const { admission } of run.events) {
    if (admission?.outcome === 'denied' || admission?.outcome === 'approval-denied') denied.add(admission.toolCallId)
    if (admission?.outcome === 'approved') approved.add(admission.toolCallId)
  }
  return (
    <Button variant="default" justify="flex-start" h="auto" py="xs" onClick={() => onSelect(run.id)}
      styles={{ label: { width: '100%', minWidth: 0 } }}>
      <Stack gap={3} w="100%" maw="100%">
        <Text size="sm" fw={600} truncate>{prompt || t('Prompt unavailable')}</Text>
        <Text size="xs" c="dimmed" truncate>{header?.name || (isFetching ? t('Loading chat…') : t('Chat unavailable'))}</Text>
        <Group gap="xs">
          <RunStatusLabel state={run.status} />
          {denied.size > 0 && <Text size="xs">{t('· {{count}} denied', { count: denied.size })}</Text>}
          {approved.size > 0 && <Text size="xs">{(approved.size === 1 ? t('· 1 approval') : t('· {{count}} approvals', { count: approved.size }))}</Text>}
          <Text size="xs" c="dimmed" ml="auto">{new Date(run.startedAt).toLocaleString()}</Text>
        </Group>
      </Stack>
    </Button>
  )
}

export function RunHistoryContent({
  runs, error, selection, onSelect, onOpenChat,
}: {
  runs?: Run[]
  error?: boolean
  selection: string
  onSelect: (id: string) => void
  onOpenChat?: (sessionId: string) => void
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<RunStatus | ''>('')
  if (error) return <Text role="alert">{t('Run history is unavailable.')}</Text>
  if (!runs) return <Text role="status">{t('Loading runs…')}</Text>
  if (selection !== 'list') {
    const run = runs.find((item) => item.id === selection)
    return (
      <Stack>
        <Button data-autofocus variant="subtle" size="compact-sm" mr="auto" leftSection={<IconArrowLeft size={14} aria-hidden />}
          onClick={() => onSelect('list')}>{t('Back to run history')}</Button>
        {run ? <RunDetail run={run} onOpenChat={onOpenChat} /> : <Text>{t('This run is unavailable.')}</Text>}
      </Stack>
    )
  }
  const visible = runs.filter((run) => !status || run.status === status)
  return (
    <Stack>
      <label>
        {t('Status')}{' '}
        <select data-autofocus value={status} onChange={(event) => setStatus(event.target.value as RunStatus | '')}>
          <option value="">{t('All statuses')}</option>
          {(['running', 'waiting', 'completed', 'failed', 'canceled', 'interrupted', 'budget-exhausted', 'expired'] as const).map((value) => (
            <option key={value} value={value}>{t(labels[value])}</option>
          ))}
        </select>
      </label>
      {visible.length === 0 && <Text>{t('No runs to show.')}</Text>}
      {visible.map((run) => (
        <RunHistoryRow key={run.id} run={run} onSelect={onSelect} />
      ))}
    </Stack>
  )
}

export function RunHistoryDialog() {
  const selection = useRouterState({ select: ({ location }) => {
    const value: unknown = (defaultParseSearch(location.searchStr) as Record<string, unknown>).runHistory
    return typeof value === 'string' ? value : undefined
  } })
  const navigate = useRunHistoryNavigation()
  const { runs, error } = useRuns(Boolean(selection))
  const { history } = useRouter()
  const { t } = useTranslation()
  return (
    <Modal opened={Boolean(selection)} onClose={() => navigate()} title={t('Run history')} size="lg">
      {selection && <RunHistoryContent runs={runs} error={error} selection={selection} onSelect={navigate}
        onOpenChat={(sessionId) => history.push(`/session/${encodeURIComponent(sessionId)}`)} />}
    </Modal>
  )
}
