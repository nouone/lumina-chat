import { Badge, Button, Group, Paper, Stack, Text, Tooltip } from '@mantine/core'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RunFileChange, RunRewindResult } from '@shared/run-checkpoints'
import { runCheckpoints } from '@/platform/run-checkpoints'
import { isRunActive, type Run } from '@/storage/RunLedger'
import { runHistoryEnabled } from '@/stores/run-history'

// Whole-run file checkpoint panel: a collapsed list of Edited/Created files plus a
// Rewind action with an inline confirm. Used under work-mode replies and in Run History.
export function RunFileChanges({ runId, active }: { runId: string; active: boolean }) {
  const { t } = useTranslation()
  const [changes, setChanges] = useState<RunFileChange[]>()
  const [expanded, setExpanded] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<RunRewindResult>()
  useEffect(() => {
    if (!window.electronAPI) return
    let current = true
    void runCheckpoints.list(runId)
      .then((list) => { if (current) setChanges(list) })
      .catch(() => { if (current) setChanges([]) })
    return () => { current = false }
    // Refetch when the run ends so writes committed late are included.
  }, [runId, active])
  if (!changes?.length) return null
  const edited = changes.filter((change) => change.kind === 'edited').length
  const created = changes.length - edited
  return (
    <Paper withBorder p="sm" mt="xs" maw="100%" data-testid={`run-file-changes-${runId}`}>
      <Stack gap="xs">
        <Group gap="xs" wrap="wrap">
          <Button size="compact-xs" variant="subtle" onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded} leftSection={expanded ? <IconChevronDown size={14} aria-hidden /> : <IconChevronRight size={14} aria-hidden />}>
            {t('{{count}} files changed', { count: changes.length })}
          </Button>
          {!confirming && (
            <Tooltip label={active ? t('Stop the run to rewind') : undefined} disabled={!active}>
              <span style={{ display: 'inline-flex' }}>
                <Button size="compact-xs" variant="subtle" disabled={active || busy} onClick={() => setConfirming(true)}>
                  {t('Rewind')}
                </Button>
              </span>
            </Tooltip>
          )}
        </Group>
        {expanded && (
          <Stack gap={2} data-testid={`run-file-list-${runId}`}>
            {changes.map((change) => (
              <Group key={change.path} gap="xs" wrap="nowrap">
                <Badge size="sm" variant="light" color={change.kind === 'created' ? 'teal' : 'blue'} tt="none">
                  {change.kind === 'created' ? t('Created') : t('Edited')}
                </Badge>
                <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>{change.path}</Text>
              </Group>
            ))}
          </Stack>
        )}
        {confirming && (
          <>
            <Text size="sm">
              {t("Rewind this run's file changes? {{edited}} edited files go back to how they were, and {{created}} created files are deleted. If you changed one of them since, Lumina keeps your version and tells you.", { edited, created })}
            </Text>
            <Group>
              <Button size="xs" data-testid={`run-rewind-confirm-${runId}`} loading={busy} onClick={() => {
                setBusy(true)
                void runCheckpoints.rewind(runId)
                  .then((rewound) => { setResult(rewound); setConfirming(false) })
                  .catch(() => {})
                  .finally(() => setBusy(false))
              }}>{t('Rewind')}</Button>
              <Button size="xs" variant="subtle" disabled={busy} onClick={() => setConfirming(false)}>{t('Cancel')}</Button>
            </Group>
          </>
        )}
        {result && (
          <Stack gap={2} role="status" data-testid={`run-rewind-result-${runId}`}>
            {result.restored.length > 0 && (
              <Text size="xs" c="green">{t('Rewound: {{count}} files restored.', { count: result.restored.length })}</Text>
            )}
            {result.conflicts.map((file) => (
              <Text key={file} size="xs">{t("Kept your version: {{path}} (changed after this run, so it wasn't touched)", { path: file })}</Text>
            ))}
            {result.unavailable.map((file) => (
              <Text key={file} size="xs" c="dimmed">{t('The snapshot for {{path}} is no longer available.', { path: file })}</Text>
            ))}
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}

// Resolves the tracked run behind a work-mode reply and renders the panel under it.
// Desktop only: no-op without the desktop bridge or with run history disabled.
export function RunFileChangesForReply({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [run, setRun] = useState<Run>()
  useEffect(() => {
    if (!runHistoryEnabled || !window.electronAPI) return
    let current = true
    let unsubscribe: (() => void) | undefined
    void import('@/stores/run-history').then(async ({ initializeRunLedger }) => {
      const ledger = await initializeRunLedger()
      if (!current) return
      // One-shot lookup goes stale once the run finishes (status changes from
      // running to a terminal state); subscribe so Rewind re-enables itself
      // instead of staying disabled with "Stop the run to rewind" forever.
      const refresh = () => {
        void ledger.findByReply(sessionId, messageId).then((found) => {
          if (current && found) setRun(found)
        }).catch(() => {})
      }
      unsubscribe = ledger.subscribe(refresh)
      refresh()
    }).catch(() => {})
    return () => { current = false; unsubscribe?.() }
  }, [sessionId, messageId])
  if (!run) return null
  return <RunFileChanges key={run.id} runId={run.id} active={isRunActive(run.status)} />
}