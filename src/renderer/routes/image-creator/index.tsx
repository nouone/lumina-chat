import {
  ActionIcon,
  Box,
  Button,
  Flex,
  Popover,
  ScrollArea,
  Stack,
  Text,
  Textarea,
  UnstyledButton,
} from '@mantine/core'
import type { ReactNode } from 'react'
import type { GenerateImageParams } from '@chatbox/core/application/image-generation'
import type { ImageGeneration, ImageGenerationModel } from '@shared/types'
import { ModelProviderEnum } from '@shared/types'
import {
  resolveImageModelFlavor,
  IMAGE_PARAMETER,
  RANDOM_SEED,
  recommendedSettingsForFlavor,
  summarizeImageParameters,
  validateImageParameterValues,
  type ImageParameterValues,
} from '@shared/image-parameters'
import {
  IconArrowUp,
  IconAdjustmentsHorizontal,
  IconChevronRight,
  IconHistory,
  IconPhoto,
  IconPlus,
  IconSparkles,
  IconX,
} from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { JK_PAGE_NAMES } from '@/analytics/jk-events'
import errorNoticeClasses from '@/components/common/ErrorNotice.module.css'
import { ImageGenerationProgressIndicator } from '@/components/chat/ImageGenerationProgressIndicator'
import { ImageModelSelect } from '@/components/ImageModelSelect'
import { SEND_BUTTON_BLOCKED_CLASS } from '@/components/InputBox/inputSurface'
import Page from '@/components/layout/Page'
import { type ImageModelGroup, useImageModelGroups } from '@/hooks/useImageModelGroups'
import { useProviders } from '@/hooks/useProviders'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import useVersion from '@/hooks/useVersion'
import { getLogger } from '@/lib/utils'
import { resumeImageGenerationWithFollowUp } from '@/packages/chatbox-cli/image-task-follow-up'
import imageFailurePlaceholder from '@/static/images/errors/img-fail-placeholder.png'
import { useAuthInfoStore } from '@/stores/authInfoStore'
import { cancelGeneration, createAndGenerate, retryGeneration } from '@/stores/imageGenerationActions'
import { imageGenerationQueueStore, useImageQueueJobs } from '@/stores/imageGenerationQueueStore'
import { useImageUpscale } from './-hooks/useImageUpscale'
import {
  deleteRecord,
  IMAGE_GEN_LIST_QUERY_KEY,
  imageGenerationStore,
  useCurrentGeneratingId,
  useCurrentRecordId,
  useImageGenerationHistory,
  useImageGenerationRecord,
} from '@/stores/imageGenerationStore'
import { useImageGenerationProgress } from '@/stores/imageGenerationProgress'
import { getModelImageSettings, imageSettingsStore } from '@/stores/imageSettingsStore'
import { loadUserPresets, saveUserPreset, type UserPreset } from '@/stores/imagePresetsStore'
import { lastUsedModelStore, useLastUsedModelStore } from '@/stores/lastUsedModelStore'
import { queryClient } from '@/stores/queryClient'
import { settingsStore, useSettingsStore } from '@/stores/settingsStore'
import * as toastActions from '@/stores/toastActions'
import { getHomeWelcomeCardMode } from '@/utils/homeWelcomeCard'
import { HISTORY_PANEL_WIDTH } from './-components/constants'
import { EmptyState } from './-components/EmptyState'
import { GeneratedImagesGallery } from './-components/GeneratedImagesGallery'
import { HistoryPanel } from './-components/HistoryPanel'
import { ImageGenerationErrorTips } from './-components/ImageGenerationErrorTips'
import { ImageSettingsPanel } from './-components/ImageSettingsPanel'
import { MobileHistoryDrawer, MobileModelDrawer, MobileSettingsDrawer } from './-components/MobileDrawers'
import {
  getHistoryImageModelDisplayName as resolveHistoryImageModelDisplayName,
  getImageModelDisplayName as resolveImageModelDisplayName,
} from './-components/model-display-name'
import { resolveImageModelSelection } from './-components/model-selection'
import { PromptDisplay } from './-components/PromptDisplay'
import { ReferenceImagesPreview } from './-components/ReferenceImagesPreview'
import { useReferenceImageDraft } from './-hooks/useReferenceImageDraft'
import { usePersistedParameterValues } from './-hooks/usePersistedParameterValues'
import { useImageParameterCapabilities } from './-hooks/useImageParameterCapabilities'

const log = getLogger('image-creator')

export const Route = createFileRoute('/image-creator/')({
  component: ImageCreatorPage,
})

/* ============================================
   Queue Strip (pending submissions while generating)
   ============================================ */

function ImageQueueStrip() {
  const { t } = useTranslation()
  const jobs = useImageQueueJobs()
  if (!jobs.length) return null

  return (
    <Flex align="center" gap="xs" wrap="wrap" data-testid="image-queue-strip">
      <Text size="xs" c="dimmed" fw={600}>
        {t('Queue')} ({jobs.length})
      </Text>
      {jobs.map((job) => (
        <Flex
          key={job.id}
          align="center"
          gap={4}
          maw={240}
          className="rounded-lg bg-[var(--chatbox-background-secondary)] px-2 py-1"
          style={{ border: '1px solid var(--chatbox-border-primary)' }}
        >
          <Text size="xs" maw={180} className="truncate">
            {job.prompt}
          </Text>
          <ActionIcon
            size="xs"
            variant="subtle"
            aria-label={t('Remove from queue')}
            onClick={() => imageGenerationQueueStore.getState().remove(job.id)}
          >
            <IconX size={12} />
          </ActionIcon>
        </Flex>
      ))}
      <UnstyledButton
        onClick={() => imageGenerationQueueStore.getState().clear()}
        className="px-1"
        aria-label={t('Clear queue')}
      >
        <Text size="xs" c="dimmed">
          {t('Clear queue')}
        </Text>
      </UnstyledButton>
    </Flex>
  )
}

/* ============================================
   Input Toolbar (Model/Settings/Reference buttons)
   ============================================ */

interface InputToolbarProps {
  isSmallScreen: boolean
  modelGroups: ImageModelGroup[]
  modelDisplayName: string
  hasSettings: boolean
  settingsPanel: ReactNode
  /** Compact "size · steps · sampler" summary shown while the panel is closed. */
  summaryChip?: string
  settingsMenuOpen: boolean
  onSettingsOpenChange: (open: boolean) => void
  onModelDrawerOpen: () => void
  onModelSelect: (provider: string, model: string) => void
  onSettingsOpen: () => void
  onAddReference: () => void
  onNewCreation: () => void
}

function InputToolbar({
  isSmallScreen,
  modelGroups,
  modelDisplayName,
  hasSettings,
  settingsPanel,
  summaryChip,
  settingsMenuOpen,
  onSettingsOpenChange,
  onModelDrawerOpen,
  onModelSelect,
  onSettingsOpen,
  onAddReference,
  onNewCreation,
}: InputToolbarProps) {
  const { t } = useTranslation()

  return (
    <Flex align="center" gap={0} className="shrink-0 w-full" justify="space-between">
      {/* Left Group: Model, Ratio, Reference */}
      <Flex align="center" gap={0}>
        {/* Model Select */}
        {isSmallScreen ? (
          <UnstyledButton
            onClick={onModelDrawerOpen}
            className="flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] transition-colors"
          >
            <IconSparkles size={16} className="text-[var(--chatbox-tint-secondary)]" />
            <Text size="sm" className="text-[var(--chatbox-tint-secondary)] max-w-[120px] truncate">
              {modelDisplayName}
            </Text>
            <IconChevronRight size={14} className="text-[var(--chatbox-tint-tertiary)] rotate-90" />
          </UnstyledButton>
        ) : (
          <ImageModelSelect modelGroups={modelGroups} onSelect={onModelSelect}>
            <UnstyledButton className="flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] transition-colors">
              <IconSparkles size={16} className="text-[var(--chatbox-tint-secondary)]" />
              <Text size="sm" className="text-[var(--chatbox-tint-secondary)] max-w-[120px] truncate">
                {modelDisplayName}
              </Text>
              <IconChevronRight size={14} className="text-[var(--chatbox-tint-tertiary)] rotate-90" />
            </UnstyledButton>
          </ImageModelSelect>
        )}

        {/* Generation Settings */}
        {hasSettings &&
          (isSmallScreen ? (
            <UnstyledButton
              onClick={onSettingsOpen}
              aria-label={t('Image Settings')}
              className="flex items-center px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] transition-colors"
            >
              <IconAdjustmentsHorizontal size={16} className="text-[var(--chatbox-tint-secondary)]" />
            </UnstyledButton>
          ) : (
            <Flex align="center" gap={4}>
              {/* Popover, not Menu: Menu treats clicks in the panel's portaled select
                  dropdowns as outside clicks and hijacks arrow keys/typing for item
                  navigation, so selects could not be changed. A fade transition keeps
                  the dropdown transform-free, so the fixed-position select menus inside
                  the panel are not clipped by its scroll area. */}
              <Popover
                position="top"
                offset={10}
                zIndex={400}
                shadow="md"
                opened={settingsMenuOpen}
                onChange={onSettingsOpenChange}
                transitionProps={{ transition: 'fade', duration: 120 }}
                closeOnEscape={false}
                trapFocus={false}
              >
                <Popover.Target>
                  <UnstyledButton
                    aria-label={t('Image Settings')}
                    aria-expanded={settingsMenuOpen}
                    onClick={() => onSettingsOpenChange(!settingsMenuOpen)}
                    className="flex items-center px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] transition-colors"
                  >
                    <IconAdjustmentsHorizontal size={16} className="text-[var(--chatbox-tint-secondary)]" />
                  </UnstyledButton>
                </Popover.Target>
                {/* The panel paints its own themed surface; the dropdown only frames it. */}
                <Popover.Dropdown
                  p={0}
                  style={{
                    background: 'var(--chatbox-background-secondary)',
                    border: '1px solid var(--chatbox-border-primary)',
                    borderRadius: 14,
                    overflow: 'hidden',
                    boxShadow: '0 16px 40px rgb(0 0 0 / 0.35), 0 2px 6px rgb(0 0 0 / 0.2)',
                  }}
                >
                  {settingsPanel}
                </Popover.Dropdown>
              </Popover>
              {/* Closed-panel summary: settings visible without opening the panel. */}
              {!settingsMenuOpen && summaryChip && (
                <Text size="xs" c="chatbox-tertiary" data-testid="image-settings-chip">
                  {summaryChip}
                </Text>
              )}
            </Flex>
          ))}

        {/* Reference Image Button */}
        <UnstyledButton
          onClick={onAddReference}
          className="flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] transition-colors"
        >
          <IconPhoto size={16} className="text-[var(--chatbox-tint-secondary)]" />
          <Text size="sm" className="text-[var(--chatbox-tint-secondary)]">
            {t('Upload')}
          </Text>
        </UnstyledButton>
      </Flex>

      {/* Right Group: New Creation */}
      <Flex align="center" gap={4}>
        {/* New Creation Button */}
        {isSmallScreen ? (
          <ActionIcon variant="light" size="md" radius="lg" onClick={onNewCreation}>
            <IconPlus size={18} />
          </ActionIcon>
        ) : (
          <Button
            variant="light"
            size="compact-md"
            radius="lg"
            fz="sm"
            leftSection={<IconPlus size={16} />}
            onClick={onNewCreation}
          >
            {t('New Creation')}
          </Button>
        )}
      </Flex>
    </Flex>
  )
}

/* ============================================
   Main Page Component
   ============================================ */

function ImageCreatorPage() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const { providers } = useProviders()
  const imageModelGroups = useImageModelGroups()
  const hasLicense = useSettingsStore((s) => Boolean(s.licenseKey))
  const hasExpiredLicense = useSettingsStore((s) => s.hasExpiredLicense)
  const isLoggedIn = useAuthInfoStore((s) => Boolean(s.accessToken && s.refreshToken))
  const { isExceeded, isExceededResolved } = useVersion()
  const welcomeCardMode = useMemo(
    () =>
      getHomeWelcomeCardMode({
        providerCount: providers.length,
        isLoggedIn,
        hasLicense,
        hasExpiredLicense,
        hideForStoreReview: isExceeded || !isExceededResolved,
      }),
    [providers.length, isLoggedIn, hasLicense, hasExpiredLicense, isExceeded, isExceededResolved]
  )

  const [prompt, setPrompt] = useState('')
  const {
    images: referenceImages,
    upload: handleImageUpload,
    addReference: handleUseAsReference,
    removeReference: handleRemoveReferenceImage,
    replace: replaceReferenceImages,
    clear: clearReferenceImages,
    beginSubmission,
  } = useReferenceImageDraft()
  const picture = useLastUsedModelStore((state) => state.picture)
  const [showHistory, setShowHistory] = useState(true)
  const [showMobileHistory, setShowMobileHistory] = useState(false)
  const selection = resolveImageModelSelection(
    imageModelGroups,
    picture?.provider ?? ModelProviderEnum.ChatboxAI,
    picture?.modelId ?? ''
  )
  const selectedProvider = selection?.provider ?? ''
  const selectedModel = selection?.model ?? ''
  const [showModelDrawer, setShowModelDrawer] = useState(false)

  // Capability-driven settings: detection refines the panel per provider/model,
  // and every choice persists independently for that pair.
  const selectedGroup = imageModelGroups.find((group) => group.providerId === selectedProvider)
  const resolvedParameters = useImageParameterCapabilities(
    selectedProvider,
    selectedModel,
    selectedGroup?.isCustom ?? false
  )
  const { paramState, setParamState } = usePersistedParameterValues(
    selectedProvider,
    selectedModel,
    resolvedParameters?.defaults
  )
  const parameterValues = paramState.values

  const handleResetSettings = useCallback(() => {
    setParamState((prev) => ({ ...prev, values: { ...(resolvedParameters?.defaults ?? {}) } }))
    if (selectedProvider && selectedModel) {
      imageSettingsStore.getState().resetModelSettings(selectedProvider, selectedModel)
    }
  }, [resolvedParameters, selectedProvider, selectedModel, setParamState])

  // Model flavor drives base resolution, presets and the recommendation offer.
  // The engine's reported model file wins over the configured model ID, which is
  // often a generic label (e.g. "Stable Diffusion 1.5" serving a Krea Turbo merge).
  const loadedModel = resolvedParameters?.loadedModel
  const flavor = useMemo(() => resolveImageModelFlavor(selectedModel, loadedModel), [selectedModel, loadedModel])

  // User-saved presets (localStorage-backed, best-effort).
  const [userPresets, setUserPresets] = useState<UserPreset[]>(() => loadUserPresets())
  const handleApplyPreset = useCallback(
    (values: ImageParameterValues) => {
      setParamState((prev) => ({ ...prev, values: { ...prev.values, ...values } }))
    },
    [setParamState]
  )
  const handleSavePreset = useCallback(
    (name: string) => {
      setUserPresets(saveUserPreset(name, parameterValues))
    },
    [parameterValues]
  )

  // After a model switch, offer the recommended settings instead of silently
  // overwriting the user's persisted values.
  const [recommendation, setRecommendation] = useState<{ label: string; hint?: string } | null>(null)
  useEffect(() => {
    if (!selectedProvider || !selectedModel) {
      setRecommendation(null)
      return
    }
    const persisted = getModelImageSettings(selectedProvider, selectedModel)
    if (!persisted?.values || !Object.keys(persisted.values).length) {
      setRecommendation(null)
      return
    }
    const rec = recommendedSettingsForFlavor(flavor)
    const differs = Object.entries(rec.values).some(([key, value]) => persisted.values[key] !== value)
    setRecommendation(
      differs ? { label: `Apply recommended settings for ${selectedModel}?`, hint: rec.hint } : null
    )
  }, [selectedProvider, selectedModel, flavor])
  const handleApplyRecommendation = useCallback(() => {
    const rec = recommendedSettingsForFlavor(flavor)
    setParamState((prev) => ({ ...prev, values: { ...prev.values, ...rec.values } }))
    setRecommendation(null)
  }, [flavor, setParamState])
  const handleDismissRecommendation = useCallback(() => setRecommendation(null), [])

  // Closed-panel summary chip: size, steps and sampler at a glance.
  const summaryChip = useMemo(() => {
    const parts: string[] = []
    const width = parameterValues[IMAGE_PARAMETER.width]
    const height = parameterValues[IMAGE_PARAMETER.height]
    if (typeof width === 'number' && typeof height === 'number') parts.push(`${width}\u00d7${height}`)
    const steps = parameterValues[IMAGE_PARAMETER.sampleSteps]
    if (typeof steps === 'number') parts.push(`${steps} steps`)
    const sampler = parameterValues[IMAGE_PARAMETER.sampler]
    if (typeof sampler === 'string' && sampler) parts.push(sampler)
    return parts.length ? parts.join(' \u00b7 ') : undefined
  }, [parameterValues])

  const [showSettings, setShowSettings] = useState(false)
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false)

  const currentGeneratingId = useCurrentGeneratingId()
  const currentRecordId = useCurrentRecordId()
  const { data: currentRecord } = useImageGenerationRecord(currentRecordId)
  const progressUpdate = useImageGenerationProgress(currentRecord?.id)

  // Standalone ESRGAN upscale of finished images (hidden when the server has no upscale model).
  const { onUpscale: handleUpscaleImage, upscalingKey } = useImageUpscale(currentRecord)

  const {
    data: historyData,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isLoading: historyLoading,
  } = useImageGenerationHistory()

  const historyCache = useMemo(() => {
    return historyData?.pages.flatMap((page) => page.items) ?? []
  }, [historyData])

  // Most recent reusable seed (any completed generation with a fixed seed).
  const lastSeed = useMemo(() => {
    for (const record of historyCache) {
      const seed = record.parameters?.[IMAGE_PARAMETER.seed]
      if (typeof seed === 'number' && seed > RANDOM_SEED) return seed
    }
    return undefined
  }, [historyCache])

  const isCurrentlyGenerating = currentGeneratingId !== null

  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const handleModelSelect = useCallback(
    (provider: string, model: string) => {
      lastUsedModelStore.getState().setPictureModel(provider, model)
    },
    []
  )

  const handleParameterChange = useCallback(
    (key: string, value: string | number | undefined) => {
      setParamState((prev) => {
        const next = { ...prev.values }
        if (value === undefined || value === '') delete next[key]
        else next[key] = value
        // The settings panel owns the ratio/dimension interplay: choosing a
        // ratio fills W/H, hand-typed dimensions mark the ratio custom, and
        // the swap control commits swapped values. Explicit dimensions win on
        // the service side.
        return { ...prev, values: next }
      })
    },
    [setParamState]
  )

  // Only validated, supported parameters reach the provider; batch count
  // drives the record's image count, the aspect ratio (when the panel
  // exposes one) becomes the record's aspect ratio, and the rest map
  // through the service.
  const buildGenerateParams = useCallback(
    (promptText: string): GenerateImageParams => {
      const validated = validateImageParameterValues(resolvedParameters?.definitions ?? [], parameterValues)
      const negativePromptValue = validated[IMAGE_PARAMETER.negativePrompt]
      const batchCount = validated[IMAGE_PARAMETER.batchCount]
      const aspectRatioValue = validated[IMAGE_PARAMETER.aspectRatio]
      return {
        prompt: promptText,
        negativePrompt: typeof negativePromptValue === 'string' ? negativePromptValue : undefined,
        referenceImages: [],
        model: { provider: selectedProvider, modelId: selectedModel },
        imageGenerateNum: typeof batchCount === 'number' ? batchCount : 1,
        aspectRatio: typeof aspectRatioValue === 'string' ? aspectRatioValue : 'auto',
        parameters: Object.keys(validated).length ? validated : undefined,
      }
    },
    [resolvedParameters, parameterValues, selectedProvider, selectedModel]
  )

  const handleSubmit = useCallback(async () => {
    if (!prompt.trim()) return
    if (!selectedModel) {
      toastActions.add(t('Please select a model'))
      return
    }

    if (selectedProvider === ModelProviderEnum.ChatboxAI && !settingsStore.getState().licenseKey) {
      toastActions.add(t('Please log in to Chatbox AI first'))
      return
    }

    try {
      const submission = beginSubmission()
      const params = { ...buildGenerateParams(prompt.trim()), referenceImages: submission.referenceImages }
      if (submission.parentIds.length > 0) params.parentIds = submission.parentIds
      if (isCurrentlyGenerating) {
        // Queue the submission: the driver starts it when the running
        // generation finishes, so new prompts can be composed while one runs.
        imageGenerationQueueStore.getState().enqueue(params)
        submission.commit()
        if (submission.complete()) setPrompt('')
        toastActions.add(t('Added to the image queue'))
        return
      }
      await createAndGenerate(params, { onRecordCreated: submission.commit })
      if (submission.complete()) setPrompt('')
    } catch (error) {
      log.error('Failed to generate image:', error)
    }
  }, [prompt, beginSubmission, isCurrentlyGenerating, t, buildGenerateParams, selectedModel, selectedProvider])

  const handleQuickPromptSubmit = useCallback(
    async (quickPrompt: string) => {
      if (!selectedModel) {
        toastActions.add(t('Please select a model'))
        return
      }

      if (selectedProvider === ModelProviderEnum.ChatboxAI && !settingsStore.getState().licenseKey) {
        toastActions.add(t('Please log in to Chatbox AI first'))
        return
      }

      try {
        const params: GenerateImageParams = {
          prompt: quickPrompt,
          referenceImages: [],
          model: {
            provider: selectedProvider,
            modelId: selectedModel,
          },
          imageGenerateNum: 1,
          aspectRatio: 'auto',
        }
        if (isCurrentlyGenerating) {
          imageGenerationQueueStore.getState().enqueue(params)
          toastActions.add(t('Added to the image queue'))
          return
        }
        await createAndGenerate(params)
      } catch (error) {
        log.error('Failed to generate image:', error)
      }
    },
    [selectedProvider, selectedModel, isCurrentlyGenerating, t]
  )

  const handleHistoryClick = useCallback(
    async (record: ImageGeneration) => {
      imageGenerationStore.getState().setCurrentRecordId(record.id)
      setPrompt(record.prompt)

      await replaceReferenceImages(record.referenceImages.map((key) => ({ storageKey: key })))
    },
    [replaceReferenceImages]
  )

  const handleNewCreation = useCallback(() => {
    void clearReferenceImages()
    imageGenerationStore.getState().setCurrentRecordId(null)
    setPrompt('')
    textareaRef.current?.focus()
  }, [clearReferenceImages])

  const handleLoadMoreHistory = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage()
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  const handleDelete = useCallback(async (id: string) => {
    try {
      await deleteRecord(id)
      queryClient.invalidateQueries({ queryKey: [IMAGE_GEN_LIST_QUERY_KEY] })
    } catch (error) {
      log.error('Failed to delete record:', error)
    }
  }, [])

  const settingsPanel = (
    <ImageSettingsPanel
      definitions={resolvedParameters?.definitions ?? []}
      values={parameterValues}
      onChange={handleParameterChange}
      onReset={handleResetSettings}
      referenceImageCount={referenceImages.length}
      reuseSeed={lastSeed}
      onReuseSeed={
        lastSeed !== undefined ? () => handleParameterChange(IMAGE_PARAMETER.seed, lastSeed) : undefined
      }
      onClose={() => {
        setSettingsMenuOpen(false)
        setShowSettings(false)
      }}
      flavor={flavor}
      recommendation={recommendation}
      onApplyRecommendation={handleApplyRecommendation}
      onDismissRecommendation={handleDismissRecommendation}
      userPresets={userPresets}
      onApplyPreset={handleApplyPreset}
      onSavePreset={handleSavePreset}
      compact={isSmallScreen}
    />
  )
  const hasSettings = (resolvedParameters?.definitions.length ?? 0) > 0

  const getImageModelDisplayName = useCallback(
    (model: ImageGenerationModel) => resolveImageModelDisplayName(model, { imageModelGroups, providers }),
    [imageModelGroups, providers]
  )

  const modelDisplayName = useMemo(() => {
    if (!selectedModel) return t('No models available')
    return getImageModelDisplayName({
      provider: selectedProvider,
      modelId: selectedModel,
    })
  }, [selectedProvider, selectedModel, getImageModelDisplayName, t])

  const getHistoryImageModelDisplayName = useCallback(
    (model: ImageGenerationModel) => resolveHistoryImageModelDisplayName(model, { imageModelGroups, providers }),
    [imageModelGroups, providers]
  )

  const headerRight = isSmallScreen ? (
    <ActionIcon
      variant="subtle"
      color="gray"
      size="md"
      radius="lg"
      onClick={() => setShowMobileHistory(true)}
      className="controls"
    >
      <IconHistory size={20} />
    </ActionIcon>
  ) : (
    <UnstyledButton
      onClick={() => setShowHistory(!showHistory)}
      className={`controls flex items-center gap-1.5 px-3 py-1.5 rounded-lg ${showHistory ? 'bg-[var(--chatbox-background-tertiary)]' : 'bg-[var(--chatbox-background-secondary)]'}`}
    >
      <IconHistory size={18} className="text-[var(--chatbox-tint-secondary)]" />
      <Text size="sm" className="text-[var(--chatbox-tint-secondary)]">
        {t('History')}
      </Text>
    </UnstyledButton>
  )

  return (
    <Page title={t('Image Creator')} right={headerRight}>
      <Flex flex={1} h="100%" className="overflow-hidden relative">
        {/* Main Content Area */}
        <Flex direction="column" flex={1} h="100%" className="overflow-hidden relative">
          {/* Results Area */}
          <ScrollArea flex={1} type="auto" offsetScrollbars={!isSmallScreen}>
            <Box maw={900} mx="auto" py="xl" px="md" className="min-h-full">
              {!currentRecord && <EmptyState onPromptSelect={handleQuickPromptSubmit} />}

              {currentRecord && (
                <Stack gap="lg" className="animate-in fade-in duration-300">
                  {currentRecord.status === 'generating' && currentRecord.generatedImages.length === 0 && (
                    <Flex justify="center" w="100%">
                      <ImageGenerationProgressIndicator update={progressUpdate} />
                    </Flex>
                  )}

                  {currentRecord.status === 'error' && currentRecord.generatedImages.length === 0 && (
                    <div className={errorNoticeClasses.placeholder}>
                      <img src={imageFailurePlaceholder} alt="" />
                    </div>
                  )}

                  {currentRecord.generatedImages.length > 0 && (
                    <Flex justify="center" w="100%">
                      <GeneratedImagesGallery
                        images={currentRecord.generatedImages}
                        thumbnails={currentRecord.generatedImageThumbnails}
                        onUseAsReference={(urlOrKey) => handleUseAsReference(urlOrKey, currentRecord.id)}
                        onUpscale={handleUpscaleImage}
                        upscalingKey={upscalingKey}
                      />
                    </Flex>
                  )}

                  <PromptDisplay
                    prompt={currentRecord.prompt}
                    modelDisplayName={getImageModelDisplayName(currentRecord.model)}
                    referenceImageCount={currentRecord.referenceImages.length}
                    parametersSummary={summarizeImageParameters(currentRecord.parameters)}
                  />

                  {currentRecord.status !== 'done' && currentRecord.taskId && !isCurrentlyGenerating && (
                    <Flex justify="center" w="100%">
                      <Button variant="light" onClick={() => void resumeImageGenerationWithFollowUp(currentRecord.id)}>
                        {t('Resume Generation')}
                      </Button>
                    </Flex>
                  )}

                  {currentRecord.status === 'error' && (
                    <ImageGenerationErrorTips
                      record={currentRecord}
                      onRetry={() => void retryGeneration(currentRecord.id)}
                      isRetrying={isCurrentlyGenerating}
                    />
                  )}
                </Stack>
              )}
            </Box>
          </ScrollArea>

          {/* Input Area */}
          <Box py="md" px="sm">
            <Stack gap="sm" maw={800} mx="auto">
              <ImageQueueStrip />
              <ReferenceImagesPreview
                images={referenceImages}
                onRemove={handleRemoveReferenceImage}
                onAddClick={() => fileInputRef.current?.click()}
              />

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => handleImageUpload(e.target.files)}
              />

              <Box
                className="rounded-lg bg-[var(--chatbox-background-secondary)] px-3 py-2"
                style={{ border: '1px solid var(--chatbox-border-primary)' }}
              >
                <Stack gap="xs">
                  {/* Input Row */}
                  <Flex align="flex-end" gap={4}>
                    <Textarea
                      ref={textareaRef}
                      placeholder={t('Describe the image you want to create...') || ''}
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      onPaste={(e) => {
                        const items = Array.from(e.clipboardData.items)
                        const images = items
                          .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                          .map((item) => item.getAsFile())
                          .filter((file): file is File => file !== null)
                        if (images.length === 0) return

                        if (!items.some((item) => item.kind === 'string' && item.type === 'text/plain')) {
                          e.preventDefault()
                        }
                        handleImageUpload(images)
                      }}
                      minRows={2}
                      maxRows={6}
                      autosize
                      size="sm"
                      className="flex-1"
                      styles={{
                        root: { flex: 1 },
                        wrapper: { flex: 1 },
                        input: {
                          border: 'none',
                          backgroundColor: 'transparent',
                          paddingLeft: 8,
                          paddingRight: 8,
                          '&:focus': { border: 'none', boxShadow: 'none' },
                        },
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault()
                          void handleSubmit()
                        }
                      }}
                    />

                    {/* Send / Stop Button */}
                    {/* Queue branch: submitting while a generation runs queues the
                        prompt; an explicit cancel stays available on the button. */}
                    {isCurrentlyGenerating ? (
                      <Flex align="center" gap={4} className="shrink-0 mb-1">
                        <ActionIcon
                          size={32}
                          variant="filled"
                          color="chatbox-brand"
                          radius="xl"
                          data-testid="image-creator-queue-submit"
                          aria-label={t('Queue image')}
                          title={t('Queue image')}
                          onClick={() => void handleSubmit()}
                          disabled={!prompt.trim() || !selectedModel}
                          className={
                            !prompt.trim() || !selectedModel ? SEND_BUTTON_BLOCKED_CLASS : undefined
                          }
                        >
                          <IconArrowUp size={16} />
                        </ActionIcon>
                        <ActionIcon
                          size={32}
                          variant="light"
                          color="dark"
                          radius="xl"
                          aria-label={t('Cancel')}
                          title={t('Cancel')}
                          onClick={() => void cancelGeneration()}
                        >
                          <IconX size={16} />
                        </ActionIcon>
                      </Flex>
                    ) : (
                      <ActionIcon
                        size={32}
                        variant="filled"
                        color="chatbox-brand"
                        radius="xl"
                        onClick={() => void handleSubmit()}
                        disabled={!prompt.trim() || !selectedModel}
                        className={
                          !prompt.trim() || !selectedModel ? SEND_BUTTON_BLOCKED_CLASS : undefined
                        }
                      >
                        <IconArrowUp size={16} />
                      </ActionIcon>
                    )}
                  </Flex>

                  {/* Toolbar Row */}
                  <InputToolbar
                    isSmallScreen={isSmallScreen}
                    modelGroups={imageModelGroups}
                    modelDisplayName={modelDisplayName}
                    hasSettings={hasSettings}
                    settingsPanel={settingsPanel}
                    summaryChip={summaryChip}
                    settingsMenuOpen={settingsMenuOpen}
                    onSettingsOpenChange={setSettingsMenuOpen}
                    onModelDrawerOpen={() => setShowModelDrawer(true)}
                    onModelSelect={handleModelSelect}
                    onSettingsOpen={() => setShowSettings(true)}
                    onAddReference={() => fileInputRef.current?.click()}
                    onNewCreation={handleNewCreation}
                  />
                </Stack>
              </Box>

              <Text className="disclaimer-safe-area" size="xs" c="dimmed" ta="center">
                {t('AI-generated images may not be accurate. Review output carefully.')}
              </Text>
            </Stack>
          </Box>
        </Flex>

        {/* Desktop History Panel */}
        {!isSmallScreen && (
          <HistoryPanel
            show={showHistory}
            width={HISTORY_PANEL_WIDTH}
            historyCache={historyCache}
            historyLoading={historyLoading}
            currentRecordId={currentRecord?.id ?? null}
            getModelDisplayName={(record) => getHistoryImageModelDisplayName(record.model)}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            onItemClick={handleHistoryClick}
            onLoadMore={handleLoadMoreHistory}
            onNewCreation={handleNewCreation}
            onClose={() => setShowHistory(false)}
            onDelete={handleDelete}
          />
        )}

        {/* Mobile Drawers */}
        {isSmallScreen && (
          <>
            <MobileHistoryDrawer
              open={showMobileHistory}
              onOpenChange={setShowMobileHistory}
              historyCache={historyCache}
              historyLoading={historyLoading}
              currentRecordId={currentRecord?.id ?? null}
              getModelDisplayName={(record) => getHistoryImageModelDisplayName(record.model)}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              onItemClick={handleHistoryClick}
              onLoadMore={handleLoadMoreHistory}
              onNewCreation={handleNewCreation}
              onDelete={handleDelete}
            />

            <MobileModelDrawer
              open={showModelDrawer}
              onOpenChange={setShowModelDrawer}
              modelGroups={imageModelGroups}
              selectedProvider={selectedProvider}
              selectedModel={selectedModel}
              onSelect={handleModelSelect}
            />

            <MobileSettingsDrawer open={showSettings} onOpenChange={setShowSettings} panel={settingsPanel} />
          </>
        )}
      </Flex>
    </Page>
  )
}
