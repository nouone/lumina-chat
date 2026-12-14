import { Button, Group, Loader, Modal, Stack, Text } from '@mantine/core'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import platform from '@/platform'
import { initializeRunLedger, stopRunsForQuit } from '@/stores/run-history'

// Shown when Quit is requested while runs are running. Main decides when to ask: the tray's Quit,
// the app menu, Cmd+Q and closing the last window all arrive here. With nothing running, Quit exits
// straight away and this never appears.
export function RunQuitGuard() {
  const { t } = useTranslation()
  const [state, setState] = useState<{ phase: 'asking' | 'stopping'; count: number }>()

  useEffect(() => platform.onRunQuitRequest?.(() => {
    void initializeRunLedger()
      .then((store) => store.list())
      .then((runs) => {
        const count = runs.filter(({ status }) => status === 'running').length
        // They finished while the request was in flight: there is nothing left to ask about.
        if (count === 0) return platform.finishRunQuit?.('stop')
        setState({ phase: 'asking', count })
      })
      // If the runs can't be read, keep them going rather than cut them off.
      .catch(() => platform.finishRunQuit?.('keep'))
  }), [])

  if (!state) return null
  const { phase, count } = state
  const keep = () => {
    setState(undefined)
    void platform.finishRunQuit?.('keep')
  }
  const stop = () => {
    setState({ phase: 'stopping', count })
    // Quit only once every run's state is saved. A run that fails to stop is settled at the next start.
    void stopRunsForQuit().catch(() => 0).finally(() => platform.finishRunQuit?.('stop'))
  }
  if (phase === 'stopping') {
    return (
      <Modal opened onClose={() => {}} withCloseButton={false} closeOnClickOutside={false} closeOnEscape={false}
        centered size="sm" title={count === 1 ? t('Stopping 1 run…') : t('Stopping {{count}} runs…', { count })}>
        <Group gap="sm" role="status" wrap="nowrap" align="flex-start">
          <Loader size="sm" aria-hidden />
          <Text size="sm">{t('Saving run states. Lumina will quit when this is done.')}</Text>
        </Group>
      </Modal>
    )
  }
  return (
    <Modal opened onClose={keep} closeOnClickOutside={false} centered size="sm"
      title={count === 1 ? t('1 run is active') : t('{{count}} runs are active', { count })}>
      <Stack gap="md">
        <Text size="sm">
          {t('Keep them going in the tray, or stop them and quit? Stopping cancels work in progress; anything cut off is marked Interrupted.')}
        </Text>
        <Group>
          <Button data-autofocus onClick={keep}>{t('Keep running in tray')}</Button>
          <Button variant="default" color="red" c="red" onClick={stop}>{t('Stop and quit')}</Button>
        </Group>
      </Stack>
    </Modal>
  )
}
