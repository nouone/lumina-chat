import { Button, Group, Paper, Stack, Text } from '@mantine/core'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { budgetStopText, continuationProposal } from '@/storage/RunBudget'
import type { Run } from '@/storage/RunLedger'
import { runHistoryEnabled } from '@/stores/run-history'

// One panel: the stop reason, a "Continue with N more ..." action and
// "Leave stopped", then an inline confirm. Used both under a stopped reply in
// the chat and inside Run History.
export function BudgetContinuation({ run }: { run: Run }) {
  const { t } = useTranslation()
  const [boundary, setBoundary] = useState<'checking' | 'safe' | 'unavailable'>('checking')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [left, setLeft] = useState(false)
  const proposal = continuationProposal(run.limits, run.budgetStop)
  useEffect(() => {
    if (!proposal) return
    let current = true
    void import('@/stores/continue-budgeted-run').then(({ findSafeRunReply }) => findSafeRunReply(run))
      .then((reply) => { if (current) setBoundary(reply ? 'safe' : 'unavailable') })
      .catch(() => { if (current) setBoundary('unavailable') })
    return () => { current = false }
  }, [run, proposal?.dimension, proposal?.next])
  if (left || !run.budgetStop) return null
  const reason = <Text size="sm" role="status">{t(budgetStopText[run.budgetStop])}</Text>
  const kept = <Text size="xs" c="dimmed">{t('Nothing after this point ran, and completed tool results are kept.')}</Text>
  if (!proposal) return (
    <Paper withBorder p="sm" mt="xs" maw="100%">
      <Stack gap="xs">
        {reason}
        {kept}
        <Text size="xs" c="dimmed">{t('Continuation is unavailable until the provider has a known price.')}</Text>
      </Stack>
    </Paper>
  )
  if (boundary === 'checking') return (
    <Paper withBorder p="sm" mt="xs" maw="100%">
      <Stack gap="xs">
        {reason}
        {kept}
        <Text size="xs" c="dimmed">{t('Checking the continuation point…')}</Text>
      </Stack>
    </Paper>
  )
  if (boundary === 'unavailable') return (
    <Paper withBorder p="sm" mt="xs" maw="100%">
      <Stack gap="xs">
        {reason}
        {kept}
        <Text size="xs" c="dimmed">{t('Continuation requires the latest reply and settled tool results. Review this run’s timeline before starting a new turn.')}</Text>
        <Button size="xs" variant="subtle" onClick={() => setLeft(true)}>{t('Leave stopped')}</Button>
      </Stack>
    </Paper>
  )

  const { dimension, previous, next } = proposal
  const scale = dimension === 'activeMs' ? 60_000 : dimension === 'costMicros' ? 1_000_000 : 1
  const label = { activeMs: t('Minutes'), toolCalls: t('Tool calls'), tokens: t('Tokens'), costMicros: t('USD') }[dimension]
  const unit = { activeMs: 'minutes', toolCalls: 'tool calls', tokens: 'tokens', costMicros: 'USD' }[dimension]
  return (
    <Paper withBorder p="sm" mt="xs" maw="100%">
      <Stack gap="xs">
        {reason}
        {kept}
        {confirm ? (
          <>
            <Text size="sm">{t('{{unit}} · current limit {{old}} · extension {{extra}} · new limit {{total}}', {
              unit: label, old: previous / scale, extra: (next - previous) / scale, total: next / scale,
            })}</Text>
            <Group>
              <Button size="xs" loading={busy} onClick={() => {
                setBusy(true)
                void import('@/stores/continue-budgeted-run').then(({ continueBudgetedRun }) => continueBudgetedRun(run, proposal))
                  .then((continued) => { if (!continued) setBoundary('unavailable') })
                  .catch(() => setBoundary('unavailable')).finally(() => setBusy(false))
              }}>{t('Confirm and continue')}</Button>
              <Button size="xs" variant="subtle" disabled={busy} onClick={() => setConfirm(false)}>{t('Cancel')}</Button>
            </Group>
          </>
        ) : (
          <Group>
            <Button size="xs" variant="light" onClick={() => setConfirm(true)}>
              {t('Continue with {{extra}} more {{unit}}', { extra: (next - previous) / scale, unit })}
            </Button>
            <Button size="xs" variant="subtle" onClick={() => setLeft(true)}>{t('Leave stopped')}</Button>
          </Group>
        )}
      </Stack>
    </Paper>
  )
}

// Resolves the budget-exhausted run behind a reply and renders the panel under
// the stopped reply. No-op unless run history is enabled.
export function BudgetContinuationForReply({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [run, setRun] = useState<Run>()
  useEffect(() => {
    if (!runHistoryEnabled) return
    let current = true
    void import('@/stores/run-history').then(async ({ initializeRunLedger }) => {
      const ledger = await initializeRunLedger()
      const found = await ledger.findByReply(sessionId, messageId)
      if (current && found?.status === 'budget-exhausted') setRun(found)
    }).catch(() => {})
    return () => { current = false }
  }, [sessionId, messageId])
  if (!run) return null
  return <BudgetContinuation key={run.id} run={run} />
}