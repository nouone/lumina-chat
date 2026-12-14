import { NumberInput, Select, SimpleGrid, Stack, Text } from '@mantine/core'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMyCopilots } from '@/hooks/useCopilots'
import { UNATTENDED_RUN_LIMITS, type RunBudgetLimits } from '@/storage/RunBudget'
import { useSettingsStore } from '@/stores/settingsStore'

export function RunBudgetSettings() {
  const { t } = useTranslation()
  const settings = useSettingsStore((state) => state.runBudgets)
  const setSettings = useSettingsStore((state) => state.setSettings)
  const { copilots } = useMyCopilots()
  const [scope, setScope] = useState('unattended')
  const copilotId = scope.startsWith('copilot:') ? scope.slice(8) : undefined
  const limits = copilotId ? settings?.copilots?.[copilotId] : scope === 'interactive' ? settings?.interactive : settings?.unattended
  const fields: Array<{ key: keyof RunBudgetLimits; label: string; scale: number; decimals: number; max: number }> = [
    { key: 'activeMs', label: t('Active time in minutes'), scale: 60_000, decimals: 2, max: 24 * 60 * 14 },
    { key: 'toolCalls', label: t('Tool calls'), scale: 1, decimals: 0, max: 1_000_000 },
    { key: 'tokens', label: t('Combined tokens'), scale: 1, decimals: 0, max: 100_000_000 },
    { key: 'costMicros', label: t('Priced spend in USD'), scale: 1_000_000, decimals: 2, max: 10_000 },
  ]

  function update(key: keyof RunBudgetLimits, scale: number, value: string | number) {
    if (typeof value === 'string' && value !== '') return
    const updated = { ...limits }
    if (value === '') delete updated[key]
    else updated[key] = Math.round(value * scale)
    const next = copilotId
      ? { ...settings, copilots: { ...settings?.copilots, [copilotId]: updated } }
      : { ...settings, [scope]: updated }
    setSettings({ runBudgets: next })
  }

  return (
    <Stack gap="sm">
      <Select label={t('Budget settings for')} value={scope} allowDeselect={false} onChange={(value) => value && setScope(value)}
        data={[
          { label: t('Interactive runs'), value: 'interactive' },
          { label: t('Autonomous and scheduled runs'), value: 'unattended' },
          ...copilots.map((copilot) => ({ label: copilot.name || t('Unnamed Copilot'), value: `copilot:${copilot.id}` })),
        ]} />
      <SimpleGrid cols={{ base: 1, xs: 2 }}>
        {fields.map(({ key, label, scale, decimals, max }) => {
          const current = limits?.[key]
          const fallback = UNATTENDED_RUN_LIMITS[key]
          return <NumberInput key={key} label={label} value={current === undefined ? '' : current / scale}
            placeholder={copilotId ? t('Inherit run defaults') ?? undefined : scope === 'interactive' ? t('Uncapped') ?? undefined : String((fallback ?? 0) / scale)}
            min={0} max={max} decimalScale={decimals} clampBehavior="strict" allowNegative={false}
            onChange={(value) => update(key, scale, value)} />
        })}
      </SimpleGrid>
      <NumberInput label={t('Approval expires after this many minutes')} value={settings?.approvalMinutes ?? ''}
        placeholder="240" min={1} max={1440} decimalScale={0} clampBehavior="strict" allowNegative={false}
        onChange={(value) => {
          if (typeof value === 'number' || value === '') setSettings({ runBudgets: { ...settings, approvalMinutes: value === '' ? undefined : value } })
        }} />
      <Text size="xs" c="dimmed">{t('Changes apply to future runs. The spend limit applies to priced providers.')}</Text>
    </Stack>
  )
}
