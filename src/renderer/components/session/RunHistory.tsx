import { Button, Group, Modal, Stack, Text } from '@mantine/core'
import { defaultParseSearch, defaultStringifySearch, useRouter, useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TIMELINE_DETAIL_INDENT } from '@/components/message-parts/timeline-primitives'
import { isRunActive, type Run, type RunEventKind, type RunStatus } from '@/storage/RunLedger'
import { initializeRunLedger } from '@/stores/run-history'

const labels: Record<RunEventKind, string> = {
  running: 'Running',
  waiting: 'Waiting for tool confirmation',
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled',
  interrupted: 'Interrupted',
  'reply-linked': 'Reply linked',
  'browser-request-blocked': 'Browser request blocked',
  'tool-admission': 'Tool admission',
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
  const [now, setNow] = useState(Date.now)
  const running = run !== undefined && isRunActive(run.status)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!run) return null
  const seconds = Math.max(0, Math.floor(((run.finishedAt ?? now) - run.startedAt) / 1000))
  return (
    <Group px="sm" py={4} gap="xs">
      <Text size="sm" role="status">{t(labels[run.status])}</Text>
      <Text size="sm" c="dimmed">{t('{{seconds}} s elapsed', { seconds })}</Text>
      <Button size="compact-xs" variant="subtle" onClick={() => onView(run.id)}>{t('View run')}</Button>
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

const detailRetentionMs = 90 * 24 * 60 * 60 * 1000

export function RunHistoryContent({
  runs, error, selection, onSelect,
}: {
  runs?: Run[]
  error?: boolean
  selection: string
  onSelect: (id: string) => void
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<RunStatus | ''>('')
  if (error) return <Text role="alert">{t('Run history is unavailable.')}</Text>
  if (!runs) return <Text role="status">{t('Loading runs…')}</Text>
  if (selection !== 'list') {
    const run = runs.find((item) => item.id === selection)
    return (
      <Stack>
        <Button data-autofocus variant="subtle" onClick={() => onSelect('list')}>{t('Back to run history')}</Button>
        {run ? (
          <>
            <Text fw={600}>{t(labels[run.status])}</Text>
            {run.sessionName && <Text size="sm">{run.sessionName}</Text>}
            {run.model && <Text size="sm">{run.model}</Text>}
            <Text size="sm">{t('Started {{time}}', { time: new Date(run.startedAt).toLocaleString() })}</Text>
            <Text size="sm">{t('{{seconds}} s elapsed', {
              seconds: Math.max(0, Math.floor(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000)),
            })}</Text>
            {run.finishedAt !== undefined && Date.now() - run.finishedAt >= detailRetentionMs ? (
              <Text size="sm">{t('Detailed events are available for 90 days. This is the run summary.')}</Text>
            ) : (
              <ol style={{ paddingInlineStart: TIMELINE_DETAIL_INDENT }}>
                {run.events.map((event) => (
                  <li key={event.sequence}>
                    <Text size="sm">
                      {t(labels[event.kind])} · {new Date(event.at).toLocaleTimeString()}
                      {event.admission && <> · {event.admission.tool} · {event.admission.outcome} {event.admission.reason}</>}
                      {event.blockedRequest && <> · {event.blockedRequest.method} {event.blockedRequest.origin} · {event.blockedRequest.reason}</>}
                    </Text>
                  </li>
                ))}
              </ol>
            )}
          </>
        ) : <Text>{t('This run is unavailable.')}</Text>}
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
          {(['running', 'waiting', 'completed', 'failed', 'canceled', 'interrupted'] as const).map((value) => (
            <option key={value} value={value}>{t(labels[value])}</option>
          ))}
        </select>
      </label>
      {visible.length === 0 && <Text>{t('No runs to show.')}</Text>}
      {visible.map((run) => (
        <Button key={run.id} variant="default" onClick={() => onSelect(run.id)}>
          {t(labels[run.status])} · {run.sessionName ?? run.model ?? t('Chat')} · {new Date(run.startedAt).toLocaleString()}
        </Button>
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
  const { t } = useTranslation()
  return (
    <Modal opened={Boolean(selection)} onClose={() => navigate()} title={t('Run history')} size="lg">
      {selection && <RunHistoryContent runs={runs} error={error} selection={selection} onSelect={navigate} />}
    </Modal>
  )
}
