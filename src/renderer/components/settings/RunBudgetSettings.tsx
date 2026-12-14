import { ActionIcon, Group, NumberInput, Paper, Select, SimpleGrid, Stack, Table, Text } from '@mantine/core'
import { IconPencil, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMyCopilots } from '@/hooks/useCopilots'
import { UNATTENDED_RUN_LIMITS, type RunBudgetLimits } from '@/storage/RunBudget'
import { useSettingsStore } from '@/stores/settingsStore'

const fields: Array<{ key: keyof RunBudgetLimits; label: string; scale: number; decimals: number; max: number }> = [
  { key: 'activeMs', label: 'Active time in minutes', scale: 60_000, decimals: 2, max: 24 * 60 * 14 },
  { key: 'toolCalls', label: 'Tool calls', scale: 1, decimals: 0, max: 1_000_000 },
  { key: 'tokens', label: 'Combined tokens', scale: 1, decimals: 0, max: 100_000_000 },
  { key: 'costMicros', label: 'Priced spend in USD', scale: 1_000_000, decimals: 2, max: 10_000 },
]

export function RunBudgetSettings() {
  const { t } = useTranslation()
  const settings = useSettingsStore((state) => state.runBudgets)
  const setSettings = useSettingsStore((state) => state.setSettings)
  const { copilots } = useMyCopilots()
  const [editingCopilot, setEditingCopilot] = useState<string>()

  function limitInput(limits: RunBudgetLimits | undefined, field: (typeof fields)[number], placeholder: string, labeled: boolean, commit: (updated: RunBudgetLimits) => void) {    const current = limits?.[field.key]
    return <NumberInput aria-label={labeled ? undefined : t(field.label) ?? undefined} label={labeled ? t(field.label) : undefined}
      value={current === undefined ? '' : current / field.scale} placeholder={placeholder}
      min={0} max={field.max} decimalScale={field.decimals} clampBehavior="strict" allowNegative={false}
      onChange={(value) => {
        if (typeof value === 'string' && value !== '') return
        const updated = { ...limits }
        if (value === null || value === '') delete updated[field.key]
        else updated[field.key] = Math.round((value as number) * field.scale)
        commit(updated)
      }} />
  }

  return (
    <Stack gap="sm">
      <Table withTableBorder={false}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th />
            <Table.Th ta="center">{t('Chats you’re watching')}</Table.Th>
            <Table.Th ta="center">{t('Autonomous & scheduled')}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {fields.map((field) => (
            <Table.Tr key={field.key}>
              <Table.Td style={{ whiteSpace: 'nowrap' }}><Text size="sm">{t(field.label)}</Text></Table.Td>
              <Table.Td>
                {limitInput(settings?.interactive, field, t('Uncapped'), false,
                  (updated) => setSettings({ runBudgets: { ...settings, interactive: updated } }))}
              </Table.Td>
              <Table.Td>
                {limitInput(settings?.unattended, field, ((UNATTENDED_RUN_LIMITS[field.key] ?? 0) / field.scale)
                  .toLocaleString('en-US', { minimumFractionDigits: field.key === 'costMicros' ? 2 : 0, maximumFractionDigits: 2 }), false,
                  (updated) => setSettings({ runBudgets: { ...settings, unattended: updated } }))}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Stack gap="xs">
        <Text fw={600}>{t('Copilot overrides')}</Text>
        {copilots.map((copilot) => {
          const override = settings?.copilots?.[copilot.id]
          const summary = override && Object.keys(override).length > 0
            ? fields.filter((field) => override[field.key] !== undefined)
              .map((field) => `${t(field.label)}: ${override[field.key]! / field.scale}`).join(' · ')
            : t('Inherits run defaults')
          const editing = editingCopilot === copilot.id
          return (
            <Paper key={copilot.id} withBorder p="sm">
              <Group justify="space-between">
                <Stack gap={2}>
                  <Text size="sm" fw={600}>{copilot.name || t('Unnamed Copilot')}</Text>
                  <Text size="xs" c="dimmed">{summary}</Text>
                </Stack>
                <Group gap={4}>
                  <ActionIcon variant="subtle" aria-label={t('Edit')} onClick={() => setEditingCopilot(editing ? undefined : copilot.id)}>
                    <IconPencil size={14} aria-hidden />
                  </ActionIcon>
                  <ActionIcon variant="subtle" aria-label={t('Remove')} onClick={() => {
                    const remaining = { ...settings?.copilots }
                    delete remaining[copilot.id]
                    setSettings({ runBudgets: { ...settings, copilots: remaining } })
                    if (editingCopilot === copilot.id) setEditingCopilot(undefined)
                  }}>
                    <IconTrash size={14} aria-hidden />
                  </ActionIcon>
                </Group>
              </Group>
              {editing && (
                <SimpleGrid cols={{ base: 1, xs: 2 }} mt="sm">
                  {fields.map((field) => limitInput(override, field, t('Inherit run defaults'), true,
                    (updated) => setSettings({ runBudgets: { ...settings, copilots: { ...settings?.copilots, [copilot.id]: updated } } })))}
                </SimpleGrid>
              )}
            </Paper>
          )
        })}
        <Select placeholder={t('Add Copilot override') ?? undefined} allowDeselect={false}
          data={copilots.filter((copilot) => settings?.copilots?.[copilot.id] === undefined)
            .map((copilot) => ({ label: copilot.name || t('Unnamed Copilot'), value: copilot.id }))}
          onChange={(value) => {
            if (!value) return
            setSettings({ runBudgets: { ...settings, copilots: { ...settings?.copilots, [value]: {} } } })
            setEditingCopilot(value)
          }} />
      </Stack>
      <NumberInput label={t('Approval expires after this many minutes')} value={settings?.approvalMinutes ?? ''}
        placeholder="240" min={1} max={1440} decimalScale={0} clampBehavior="strict" allowNegative={false}
        onChange={(value) => {
          if (typeof value === 'number' || value === '' || value === null) setSettings({ runBudgets: { ...settings, approvalMinutes: value === '' || value === null ? undefined : value } })
        }} />
      <Text size="xs" c="dimmed">{t('Changes apply to future runs. The spend limit applies to priced providers.')}</Text>
    </Stack>
  )
}