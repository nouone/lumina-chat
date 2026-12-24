import { ActionIcon, Button, Group, Select, Stack, Switch, Text, Textarea, TextInput, NumberInput, MultiSelect } from '@mantine/core'
import { IconPencil, IconPlayerPlay, IconTrash } from '@tabler/icons-react'
import {
  describeSchedule,
  SCHEDULED_TASK_CHANNELS,
  type Schedule,
  type ScheduledTask,
  type ScheduledTaskInput,
} from '@shared/scheduled-tasks'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMyCopilots } from '@/hooks/useCopilots'
import platform from '@/platform'

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

type Draft = {
  id?: string
  name: string
  prompt: string
  kind: Schedule['kind']
  at: string
  minutes: number
  time: string
  days: string[]
  copilotId: string | null
  enabled: boolean
  learning: boolean
}

const localInput = (ms: number) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000)
  return d.toISOString().slice(0, 16)
}

const emptyDraft = (): Draft => ({
  name: '',
  prompt: '',
  kind: 'daily',
  at: localInput(Date.now() + 60 * 60_000),
  minutes: 60,
  time: '07:00',
  days: [],
  copilotId: null,
  enabled: true,
  learning: false,
})

function toDraft(task: ScheduledTask): Draft {
  const draft = emptyDraft()
  const s = task.schedule
  return {
    ...draft,
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    kind: s.kind,
    at: s.kind === 'once' ? localInput(s.at) : draft.at,
    minutes: s.kind === 'every' ? s.minutes : draft.minutes,
    time: s.kind === 'daily' ? s.time : draft.time,
    days: s.kind === 'daily' ? (s.days ?? []).map(String) : [],
    copilotId: task.copilotId ?? null,
    enabled: task.enabled,
    learning: task.learning === true,
  }
}

function toInput(draft: Draft, current?: ScheduledTask): ScheduledTaskInput {
  const schedule: Schedule =
    draft.kind === 'once'
      ? { kind: 'once', at: new Date(draft.at).getTime() }
      : draft.kind === 'every'
        ? { kind: 'every', minutes: draft.minutes }
        : { kind: 'daily', time: draft.time, ...(draft.days.length ? { days: draft.days.map(Number) } : {}) }
  return {
    name: draft.name,
    prompt: draft.prompt,
    schedule,
    ...(draft.copilotId ? { copilotId: draft.copilotId } : {}),
    ...(current?.provider ? { provider: current.provider, modelId: current.modelId } : {}),
    enabled: draft.enabled,
    learning: draft.learning,
  }
}

/** Phase 2: scheduled tasks (docs/Phase-2-scheduled-assistants.md). Desktop only. */
export function ScheduledTasksSettings() {
  const { t } = useTranslation()
  const available = platform.type === 'desktop' && Boolean(window.electronAPI)
  const { copilots } = useMyCopilots()
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState<string>()

  const call = useCallback(
    async <T,>(channel: string, ...args: unknown[]): Promise<T | undefined> => {
      try {
        setError(undefined)
        return (await window.electronAPI.invoke(channel, ...args)) as T
      } catch (e) {
        setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
        return undefined
      }
    },
    []
  )
  const refresh = useCallback(async () => {
    const list = await call<ScheduledTask[]>(SCHEDULED_TASK_CHANNELS.list)
    if (list) setTasks(list)
  }, [call])

  useEffect(() => {
    if (!available) return
    void refresh()
    const timer = setInterval(() => void refresh(), 15_000)
    return () => clearInterval(timer)
  }, [available, refresh])

  if (!available) return <Text size="sm" c="dimmed">{t('Scheduled tasks run in the desktop app.')}</Text>

  const save = async () => {
    if (!draft) return
    const current = tasks.find((task) => task.id === draft.id)
    if (await call(SCHEDULED_TASK_CHANNELS.save, toInput(draft, current), draft.id)) {
      setDraft(undefined)
      void refresh()
    }
  }
  const assistantName = (id?: string) => copilots.find((c) => c.id === id)?.name

  return (
    <Stack gap="sm">
      {tasks.length === 0 && !draft && (
        <Text size="sm" c="dimmed">
          {t('No scheduled tasks yet. Add one here, or ask in any chat, for example "every weekday at 7am, summarize the news".')}
        </Text>
      )}
      {tasks.map((task) => (
        <Group key={task.id} justify="space-between" wrap="nowrap" align="flex-start">
          <Stack gap={2} style={{ minWidth: 0 }}>
            <Text size="sm" fw={600} truncate>
              {task.name}
            </Text>
            <Text size="xs" c="dimmed">
              {describeSchedule(task.schedule)}
              {assistantName(task.copilotId) ? ` · ${assistantName(task.copilotId)}` : ''}
              {task.enabled && task.nextRunAt ? ` · ${t('next')} ${new Date(task.nextRunAt).toLocaleString()}` : ''}
            </Text>
            {task.lastRunAt && (
              <Text size="xs" c={task.lastOutcome === 'failed' ? 'red' : 'dimmed'}>
                {t('last')} {new Date(task.lastRunAt).toLocaleString()} · {task.lastOutcome}
                {task.lastError ? ` · ${task.lastError}` : ''}
              </Text>
            )}
            {task.learning && (
              <Stack gap={2} mt={4}>
                <Text size="xs" fw={600}>
                  {t('Self-learning')} · {t('{{count}} notes', { count: task.notes?.length ?? 0 })}
                </Text>
                {(task.notes ?? []).map((note, index) => (
                  <Text key={index} size="xs" c="dimmed">
                    • {note.text}
                    {note.status === 'trial' ? ` (${t('on trial')})` : ''}
                  </Text>
                ))}
                {task.learningLog?.[0] && (
                  <Text size="xs" c="dimmed" fs="italic">
                    {t('Latest')}: {task.learningLog[0]}
                  </Text>
                )}
                {(task.notes?.length || task.lastResult) ? (
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    w="fit-content"
                    onClick={() => void call(SCHEDULED_TASK_CHANNELS.clearNotes, task.id).then(refresh)}
                  >
                    {t('Forget what it learned')}
                  </Button>
                ) : null}
              </Stack>
            )}
          </Stack>
          <Group gap={4} wrap="nowrap">
            <Switch
              aria-label={t('Enabled')}
              checked={task.enabled}
              onChange={(e) => {
                void call(SCHEDULED_TASK_CHANNELS.save, { ...toInput(toDraft(task), task), enabled: e.currentTarget.checked }, task.id).then(refresh)
              }}
            />
            <ActionIcon variant="subtle" aria-label={t('Run now')} onClick={() => void call(SCHEDULED_TASK_CHANNELS.runNow, task.id).then(refresh)}>
              <IconPlayerPlay size={16} />
            </ActionIcon>
            <ActionIcon variant="subtle" aria-label={t('Edit')} onClick={() => setDraft(toDraft(task))}>
              <IconPencil size={16} />
            </ActionIcon>
            <ActionIcon variant="subtle" color="red" aria-label={t('Delete')} onClick={() => void call(SCHEDULED_TASK_CHANNELS.remove, task.id).then(refresh)}>
              <IconTrash size={16} />
            </ActionIcon>
          </Group>
        </Group>
      ))}
      {draft ? (
        <Stack gap="xs">
          <TextInput label={t('Name')} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })} />
          <Textarea
            label={t('Prompt')}
            description={t('Sent as a message each time. Each run starts fresh, so include everything it needs.')}
            autosize
            minRows={3}
            value={draft.prompt}
            onChange={(e) => setDraft({ ...draft, prompt: e.currentTarget.value })}
          />
          <Group grow align="flex-end">
            <Select
              label={t('Repeat')}
              value={draft.kind}
              allowDeselect={false}
              data={[
                { value: 'daily', label: t('Daily') },
                { value: 'every', label: t('Every N minutes') },
                { value: 'once', label: t('Once') },
              ]}
              onChange={(value) => value && setDraft({ ...draft, kind: value as Schedule['kind'] })}
            />
            {draft.kind === 'once' && (
              <TextInput type="datetime-local" label={t('At')} value={draft.at} onChange={(e) => setDraft({ ...draft, at: e.currentTarget.value })} />
            )}
            {draft.kind === 'every' && (
              <NumberInput label={t('Minutes')} min={5} value={draft.minutes} onChange={(v) => setDraft({ ...draft, minutes: Number(v) || 5 })} />
            )}
            {draft.kind === 'daily' && (
              <TextInput type="time" label={t('Time')} value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.currentTarget.value })} />
            )}
          </Group>
          {draft.kind === 'daily' && (
            <MultiSelect
              label={t('Days')}
              placeholder={draft.days.length ? undefined : t('Every day')}
              data={DAYS.map((label, i) => ({ value: String(i), label: t(label) }))}
              value={draft.days}
              onChange={(days) => setDraft({ ...draft, days })}
            />
          )}
          <Select
            label={t('Assistant')}
            placeholder={t('None')}
            clearable
            value={draft.copilotId}
            data={copilots.map((c) => ({ value: c.id, label: c.name }))}
            onChange={(copilotId) => setDraft({ ...draft, copilotId })}
          />
          <Switch
            label={t('Self-learning')}
            description={t('Each run starts fresh in its own chat and keeps short notes on what worked. Your Judge model checks every change, and a note stays only if the next run is as good or better with less work.')}
            checked={draft.learning}
            onChange={(e) => setDraft({ ...draft, learning: e.currentTarget.checked })}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDraft(undefined)}>
              {t('Cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={!draft.name.trim() || !draft.prompt.trim()}>
              {t('Save')}
            </Button>
          </Group>
        </Stack>
      ) : (
        <Group>
          <Button variant="light" onClick={() => setDraft(emptyDraft())}>
            {t('Add scheduled task')}
          </Button>
        </Group>
      )}
      {error && (
        <Text size="xs" c="red">
          {error}
        </Text>
      )}
    </Stack>
  )
}
