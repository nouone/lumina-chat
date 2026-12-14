import { Button, Flex, Group, SegmentedControl, Slider, Stack, Switch, Text } from '@mantine/core'
import type { ExecutorJudgeMode } from '@chatbox/core/domain/settings/settings-schema'
import type { ProviderModelInfo } from '@shared/types'
import {
  getReasoningControlCapabilities,
  getReasoningControlOptions,
  resolveJudgeReasoningLevel,
  type ReasoningControlLevel,
  type ReasoningControlOption,
} from '@shared/utils/reasoning-control'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { enrichModelsFromRegistry } from '@/packages/model-registry/enrich'
import { useProviders } from '@/hooks/useProviders'
import { useSettingsStore } from '@/stores/settingsStore'

export interface ExecutorJudgeSettingsValue {
  enabled?: boolean
  mode?: ExecutorJudgeMode
  judgeProvider?: string
  judgeModelId?: string
  maxCycles?: number
  /** Judge reasoning effort; unset follows the global default, then Medium where supported. */
  judgeReasoningEffort?: ReasoningControlLevel
}

export interface JudgeSettingsContentProps {
  /** The chat's own Judge settings (per-chat overrides). */
  settings: ExecutorJudgeSettingsValue | undefined
  /** Called with the merged per-chat override; `undefined` values remove keys. */
  onPatch: (patch: Partial<ExecutorJudgeSettingsValue>) => void
  /** Disable editing while the chat's capabilities are locked. */
  disabled?: boolean
  /**
   * The chat's own model selection, the runtime fallback for an unset Judge
   * provider/model. Needed so the Reasoning Effort control detects the
   * capabilities of the model a "Same as chat model" Judge actually runs.
   */
  sessionModel?: { provider?: string; modelId?: string }
}

/**
 * Executor-Judge configuration shared by the composer Work Mode panel and the
 * conversation settings panel. Minimalist: one switch, one mode control, one
 * model line, one cycle slider. Unset values follow the global defaults.
 */
export const JudgeSettingsContent: FC<JudgeSettingsContentProps> = ({ settings, onPatch, disabled, sessionModel }) => {
  const { t } = useTranslation()
  const globalJudge = useSettingsStore((s) => s.executorJudge)
  // Every configured provider (API key, OAuth such as ChatGPT Subscription,
  // and custom providers) with its enriched model list — the same source the
  // model picker uses, so OpenRouter and friends are selectable as Judge.
  const { providers: configuredProviders } = useProviders()

  const effectiveEnabled = settings?.enabled ?? globalJudge?.enabled ?? false
  const effectiveMode = settings?.mode ?? globalJudge?.mode ?? 'supervised'
  const effectiveCycles = settings?.maxCycles ?? globalJudge?.maxCycles ?? 3

  const providerChoices = configuredProviders.map((provider) => ({ id: provider.id, label: provider.name }))
  const selectedProvider = settings?.judgeProvider ?? globalJudge?.judgeProvider
  const providerModels = selectedProvider
    ? (configuredProviders.find((provider) => provider.id === selectedProvider)?.models ?? [])
    : []

  // Reasoning Effort: resolved for the model the Judge ACTUALLY runs, mirroring
  // the runtime fallback (Judge provider/model, then the chat's own selection).
  const judgeProviderId = selectedProvider ?? sessionModel?.provider
  const judgeModelId = settings?.judgeModelId ?? globalJudge?.judgeModelId ?? sessionModel?.modelId
  const judgeProviderModels = judgeProviderId
    ? (configuredProviders.find((provider) => provider.id === judgeProviderId)?.models ?? [])
    : []
  const judgeModelInfo: ProviderModelInfo | null = judgeProviderId && judgeModelId
    ? (judgeProviderModels.find((model) => model.modelId === judgeModelId)
      ?? enrichModelsFromRegistry([{ modelId: judgeModelId }], judgeProviderId)[0])
    : null
  const reasoningCapabilities = getReasoningControlCapabilities(judgeProviderId, judgeModelInfo)
  const reasoningOptions = getReasoningControlOptions(judgeProviderId, judgeModelInfo)
  const configuredReasoning = settings?.judgeReasoningEffort ?? globalJudge?.judgeReasoningEffort
  const effectiveReasoning = resolveJudgeReasoningLevel(configuredReasoning, reasoningOptions)
  const reasoningSupported = reasoningCapabilities.supported && reasoningOptions.length > 0

  return (
    <Stack gap="sm" px="sm" py="xs" data-testid="judge-settings-content">
      <Flex justify="space-between" align="center" gap="sm">
        <Stack gap={0} className="min-w-0">
          <Text size="xs" fw={500} c="chatbox-primary">
            {t('Enable Judge')}
          </Text>
          <Text size="xs" c="chatbox-secondary" className="leading-snug">
            {t('A second model reviews the Executor’s work and requests corrections.')}
          </Text>
        </Stack>
        <Switch
          data-testid="judge-enabled-toggle"
          size="xs"
          checked={effectiveEnabled}
          disabled={disabled}
          onChange={(e) => onPatch({ enabled: e.currentTarget.checked })}
        />
      </Flex>

      <Stack gap={4}>
        <Text size="xs" fw={500} c="chatbox-primary">
          {t('Review Mode')}
        </Text>
        <SegmentedControl
          data-testid="judge-mode-control"
          size="xs"
          fullWidth
          value={effectiveMode}
          disabled={disabled || !effectiveEnabled}
          data={[
            { value: 'manual', label: t('Manual') },
            { value: 'supervised', label: t('Supervised') },
            { value: 'autonomous', label: t('Autonomous') },
          ]}
          onChange={(value) => onPatch({ mode: value as ExecutorJudgeMode })}
        />
        <Text size="xs" c="chatbox-secondary" className="leading-snug">
          {effectiveMode === 'manual'
            ? t('Review on request; corrections only when you ask.')
            : effectiveMode === 'supervised'
              ? t('Each correction waits for your approval.')
              : t('Review and correct in a bounded loop without pausing.')}
        </Text>
      </Stack>

      <Stack gap={4}>
        <Text size="xs" fw={500} c="chatbox-primary">
          {t('Judge Model')}
        </Text>
        <Group gap="xs" wrap="nowrap">
          <select
            aria-label={t('Judge Provider') ?? undefined}
            className="min-w-0 flex-1 rounded border border-[var(--mantine-color-default-border)] bg-[var(--mantine-color-body)] px-1.5 py-1 text-xs"
            value={selectedProvider ?? ''}
            disabled={disabled || !effectiveEnabled}
            onChange={(e) =>
              onPatch({ judgeProvider: e.currentTarget.value || undefined, judgeModelId: undefined })
            }
          >
            <option value="">{t('Same as chat model')}</option>
            {providerChoices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label}
              </option>
            ))}
          </select>
          <select
            aria-label={t('Judge Model') ?? undefined}
            className="min-w-0 flex-1 rounded border border-[var(--mantine-color-default-border)] bg-[var(--mantine-color-body)] px-1.5 py-1 text-xs"
            value={settings?.judgeModelId ?? ''}
            disabled={disabled || !effectiveEnabled || !selectedProvider}
            onChange={(e) => onPatch({ judgeModelId: e.currentTarget.value || undefined })}
          >
            <option value="">{t('Provider default')}</option>
            {providerModels.map((model) => (
              <option key={model.modelId} value={model.modelId}>
                {model.nickname || model.modelId}
              </option>
            ))}
          </select>
        </Group>
      </Stack>

      {/* Hidden entirely for models without reasoning control: an unsupported
          control must never appear and silently do nothing. */}
      {reasoningSupported && (
        <Stack gap={4}>
          <Text size="xs" fw={500} c="chatbox-primary">
            {t('Reasoning Effort')}
          </Text>
          <select
            aria-label={t('Judge Reasoning Effort') ?? undefined}
            data-testid="judge-reasoning-effort"
            className="min-w-0 rounded border border-[var(--mantine-color-default-border)] bg-[var(--mantine-color-body)] px-1.5 py-1 text-xs"
            value={effectiveReasoning}
            disabled={disabled || !effectiveEnabled}
            onChange={(e) => onPatch({ judgeReasoningEffort: e.currentTarget.value as ReasoningControlLevel })}
          >
            {reasoningOptions.map((option) => (
              <option key={option.level} value={option.level}>
                {formatReasoningOptionLabel(option, t)}
              </option>
            ))}
          </select>
          {configuredReasoning === undefined && effectiveReasoning !== 'default' && (
            <Text size="xs" c="chatbox-secondary" className="leading-snug">
              {t('Default: {{level}} for this model.', { level: effectiveReasoning })}
            </Text>
          )}
        </Stack>
      )}

      <Stack gap={4}>
        <Flex justify="space-between" align="center">
          <Text size="xs" fw={500} c="chatbox-primary">
            {t('Max Review Cycles')}
          </Text>
          <Text size="xs" c="chatbox-secondary">
            {effectiveCycles}
          </Text>
        </Flex>
        <Slider
          data-testid="judge-cycles-slider"
          size="xs"
          min={1}
          max={5}
          step={1}
          value={effectiveCycles}
          disabled={disabled || !effectiveEnabled}
          onChange={(value) => onPatch({ maxCycles: value })}
        />
      </Stack>

      {(settings?.judgeProvider !== undefined ||
        settings?.judgeModelId !== undefined ||
        settings?.judgeReasoningEffort !== undefined) && (
        <Button
          size="xs"
          variant="subtle"
          data-testid="judge-reset-override"
          disabled={disabled}
          onClick={() =>
            onPatch({ judgeProvider: undefined, judgeModelId: undefined, judgeReasoningEffort: undefined })
          }
        >
          {t('Reset Judge model override')}
        </Button>
      )}
    </Stack>
  )
}

// Literal labels for the shared reasoning-control options ('on' is the toggle
// kind's high level). Mirrors ReasoningControlButton's vocabulary.
function formatReasoningOptionLabel(option: ReasoningControlOption, t: (key: string) => string): string {
  if (option.label === 'on') return t('On')
  switch (option.level) {
    case 'default':
      return t('Default')
    case 'off':
      return t('Off')
    case 'low':
      return t('Low')
    case 'medium':
      return t('Medium')
    case 'high':
      return t('High')
    case 'minimal':
      return 'Minimal'
    case 'xhigh':
      return 'Extra high'
    case 'max':
      return 'Max'
  }
}