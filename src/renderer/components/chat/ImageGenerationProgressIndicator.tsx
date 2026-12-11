import { Box, Group, Image, Progress, Skeleton, Text } from '@mantine/core'
import { IconLoader } from '@tabler/icons-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ImageGenerationProgressUpdate } from '@chatbox/core/application/image-generation'
import { formatElapsedTime } from '@/hooks/useThinkingTimer'

/**
 * Compact telemetry line for image generation, matching the timeline row
 * typography: "Generating image · Step 18/30 · 60% · 4.3 it/s · 4.2s".
 * Fields appear only when the provider advertises them; when nothing detailed
 * is available the line stays at "Generating image" and the bar below runs
 * indeterminate.
 */
export function formatImageGenerationProgress(update: ImageGenerationProgressUpdate | undefined): string | undefined {
  if (!update) return undefined
  const parts: string[] = []
  // The execution stage is the primary label whenever the provider reports it,
  // shown alongside step telemetry rather than replaced by it.
  if (update.stage) {
    parts.push(update.detail ? `${update.stage} (${update.detail})` : update.stage)
  }
  if (update.step !== undefined && update.totalSteps !== undefined && update.totalSteps > 0) {
    parts.push(`Step ${update.step}/${update.totalSteps}`)
  }
  if (update.percent !== undefined) {
    parts.push(`${Math.round(update.percent)}%`)
  }
  if (update.iterationsPerSecond !== undefined && update.iterationsPerSecond > 0) {
    parts.push(`${update.iterationsPerSecond.toFixed(1)} it/s`)
  }
  if (update.elapsedMs !== undefined && update.elapsedMs > 0) {
    parts.push(formatElapsedTime(update.elapsedMs))
  }
  if (update.remainingMs !== undefined && update.remainingMs > 0) {
    parts.push(`ETA ${formatElapsedTime(update.remainingMs)}`)
  }
  if (parts.length === 0 && update.queuePosition !== undefined) {
    parts.push(`Queued · #${update.queuePosition + 1}`)
  }
  return parts.length ? parts.join(' · ') : undefined
}

export const ImageGenerationProgressIndicator = memo(function ImageGenerationProgressIndicator({
  update,
}: {
  update?: ImageGenerationProgressUpdate
}) {
  const { t } = useTranslation()
  const detail = formatImageGenerationProgress(update)
  const percent =
    update?.percent !== undefined ? Math.min(100, Math.max(0, update.percent)) : undefined
  return (
    <Box style={{ maxWidth: 420 }} data-testid="image-generation-progress">
      <Group gap={6} align="center" wrap="nowrap">
        <IconLoader
          size={13}
          className="animate-spin shrink-0"
          color="var(--chatbox-tint-brand)"
          style={{ display: 'block' }}
        />
        <Text size="xs" c="chatbox-secondary" lh="16px" truncate="end" style={{ fontSize: 13 }}>
          {detail ? `${t('Generating image')} · ${detail}` : t('Generating image')}
        </Text>
        {update?.previewImage && (
          <Image
            src={update.previewImage}
            w={32}
            h={32}
            radius={4}
            fit="cover"
            style={{ flexShrink: 0 }}
            data-testid="image-generation-preview"
          />
        )}
      </Group>
      {/* Indeterminate shimmer until the provider publishes step-level telemetry. */}
      {percent === undefined ? (
        <Skeleton height={3} radius={1} animate style={{ marginTop: 4, maxWidth: 320 }} aria-label={t('Generating image') as string} />
      ) : (
        <Progress value={percent} size={3} radius={1} color="var(--chatbox-tint-brand)" style={{ marginTop: 4, maxWidth: 320 }} aria-label={t('Generating image') as string} />
      )}
    </Box>
  )
})