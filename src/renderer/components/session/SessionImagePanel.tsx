import { Button, Flex, Loader, Text } from '@mantine/core'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useImageModelGroups } from '@/hooks/useImageModelGroups'
import { useProviders } from '@/hooks/useProviders'
import { GeneratedImagesGallery } from '@/routes/image-creator/-components/GeneratedImagesGallery'
import { getImageModelDisplayName } from '@/routes/image-creator/-components/model-display-name'
import { PromptDisplay } from '@/routes/image-creator/-components/PromptDisplay'
import { useImageUpscale } from '@/routes/image-creator/-hooks/useImageUpscale'
import { imageGenerationStore, useImageGenerationRecord } from '@/stores/imageGenerationStore'
import { uiStore } from '@/stores/uiStore'

/**
 * The conversation panel's Image tab: an image this chat generated, shown with Image Creator's own
 * gallery (full-size viewer, download) and prompt display. "Open in Image Creator" continues there;
 * deleting the image there (or anywhere) removes this tab.
 */
export function SessionImagePanel({ sessionId, recordId }: { sessionId: string; recordId: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { data: record, isLoading } = useImageGenerationRecord(recordId)
  const { onUpscale, upscalingKey } = useImageUpscale(record)
  const { providers } = useProviders()
  const imageModelGroups = useImageModelGroups()
  const modelDisplayName = useMemo(
    () => (record ? getImageModelDisplayName(record.model, { imageModelGroups, providers }) : ''),
    [record, imageModelGroups, providers]
  )

  const missing = !isLoading && !record
  useEffect(() => {
    if (missing) uiStore.getState().clearSessionImage(sessionId, recordId)
  }, [missing, sessionId, recordId])

  const openInImageCreator = () => {
    imageGenerationStore.getState().setCurrentRecordId(recordId)
    void navigate({ to: '/image-creator' })
  }

  if (isLoading) {
    return (
      <Flex justify="center" py="xl">
        <Loader size="sm" />
      </Flex>
    )
  }
  if (!record) return null

  return (
    <Flex direction="column" gap="md" align="center">
      {record.generatedImages.length > 0 ? (
        <GeneratedImagesGallery
          images={record.generatedImages}
          thumbnails={record.generatedImageThumbnails}
          onUseAsReference={openInImageCreator}
          onUpscale={onUpscale}
          upscalingKey={upscalingKey}
        />
      ) : record.status === 'generating' ? (
        <Loader size="sm" />
      ) : (
        <Text size="sm" c="red">
          {record.error || t('Image generation failed')}
        </Text>
      )}
      <PromptDisplay
        prompt={record.prompt}
        modelDisplayName={modelDisplayName}
        referenceImageCount={record.referenceImages.length}
      />
      <Button variant="light" size="xs" onClick={openInImageCreator}>
        {t('Open in Image Creator')}
      </Button>
    </Flex>
  )
}
