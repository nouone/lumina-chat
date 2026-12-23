import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Checkbox, Flex, Loader, NumberInput, Stack, Text, TextInput, UnstyledButton } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { ModelProviderEnum, ModelProviderType, type ProviderModelInfo } from '@shared/types'
import { LOCAL_ENGINE_PROVIDER_IDS } from '@shared/providers/local-engine-defaults'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createModelDependencies } from '@/adapters'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { AppTooltip as Tooltip } from '@/components/ui/tooltip'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'
import {
  describeConversationCache,
  describeDetection,
  detectModelCapabilities,
  type ModelDetectionResult,
} from '@/utils/model-detector'
import { type ModelTestState, testModelCapabilities } from '@/utils/model-tester'

const ModelEdit = NiceModal.create((props: { model?: ProviderModelInfo; providerId?: string }) => {
  const modal = useModal()
  const { t } = useTranslation()

  const isNew = !props.model
  const [modelId, setModelId] = useState(props.model?.modelId || '')
  const [nickname, setNickname] = useState(props.model?.nickname || '')
  const [capabilities, setCapabilities] = useState(props.model?.capabilities || [])
  const [type, setType] = useState<ProviderModelInfo['type']>(props.model?.type || 'chat')
  const [contextWindow, setContextWindow] = useState<number | undefined>(props.model?.contextWindow)
  const [maxOutput, setMaxOutput] = useState<number | undefined>(props.model?.maxOutput)
  const [reasoningControl, setReasoningControl] = useState(props.model?.reasoningControl)
  const [conversationCache, setConversationCache] = useState(props.model?.conversationCache)
  const provider = settingsStore.getState().customProviders?.find((item) => item.id === props.providerId)
  const canUseStrata =
    provider?.type === ModelProviderType.OpenAI ||
    props.providerId === ModelProviderEnum.Custom ||
    (!!props.providerId && LOCAL_ENGINE_PROVIDER_IDS.has(props.providerId))
  const [testState, setTestState] = useState<ModelTestState>({
    testing: false,
  })
  const [detectState, setDetectState] = useState<{
    detecting: boolean
    result?: ModelDetectionResult
    error?: string
  }>({ detecting: false })

  const typeOptions = [
    { value: 'chat', label: t('Chat')?.toString() ?? 'Chat' },
    { value: 'image', label: t('Image')?.toString() ?? 'Image' },
    { value: 'embedding', label: t('Embedding')?.toString() ?? 'Embedding' },
    { value: 'rerank', label: t('Rerank')?.toString() ?? 'Rerank' },
  ]

  useEffect(() => {
    setModelId(props.model?.modelId || '')
    setNickname(props.model?.nickname || '')
    setCapabilities(props.model?.capabilities || [])
    setType(props.model?.type || 'chat')
    setContextWindow(props.model?.contextWindow)
    setMaxOutput(props.model?.maxOutput)
    setReasoningControl(props.model?.reasoningControl)
    setConversationCache(props.model?.conversationCache)
    setTestState({ testing: false })
    setDetectState({ detecting: false })
  }, [props])

  // The spinner covers the basic test only; vision and tool-use probes keep running
  // quietly after "Test successful" and tick their capability boxes when they pass.
  const basicTestDone = testState.basicTest?.status === 'success' || testState.basicTest?.status === 'error'

  const handleTestModel = async () => {
    if (!modelId || !props.providerId || testState.testing) return

    const configs = await platform.getConfig()
    const dependencies = await createModelDependencies()

    await testModelCapabilities({
      providerId: props.providerId,
      modelId,
      modelType: type,
      settings: settingsStore.getState(),
      configs,
      dependencies,
      onStateChange: (state) => {
        setTestState(state)

        // Auto-enable capabilities based on test results
        if (state.visionTest?.status === 'success') {
          setCapabilities((prev = []) => (prev.includes('vision') ? prev : [...prev, 'vision']))
        }
        if (state.toolTest?.status === 'success') {
          setCapabilities((prev = []) => (prev.includes('tool_use') ? prev : [...prev, 'tool_use']))
        }
      },
    })
  }

  // Detection reads what the server advertises (GET /props, falling back to
  // GET /v1/models). It is separate from Test Model, which probes behavior by
  // actually sending requests.
  const handleDetectModel = async () => {
    if (!modelId || !props.providerId) return

    const dependencies = await createModelDependencies()
    setDetectState({ detecting: true })
    try {
      const result = await detectModelCapabilities({
        providerId: props.providerId,
        modelId,
        settings: settingsStore.getState(),
        dependencies,
      })
      if (result.patch.contextWindow) setContextWindow(result.patch.contextWindow)
      if (result.patch.capabilities) setCapabilities(result.patch.capabilities)
      if (result.patch.reasoningControl) setReasoningControl(result.patch.reasoningControl)
      if (result.patch.conversationCache) setConversationCache(result.patch.conversationCache)
      setDetectState({ detecting: false, result })
    } catch (e: unknown) {
      const error = e as { message?: string }
      setDetectState({ detecting: false, error: error?.message || String(e) })
    }
  }

  const handleCancel = () => {
    modal.resolve()
    modal.hide()
  }

  const handleSave = () => {
    modal.resolve({
      modelId,
      apiStyle: props.model?.apiStyle,
      type,
      nickname: nickname || undefined,
      capabilities,
      contextWindow,
      maxOutput,
      reasoningControl,
      conversationCache,
    })
    modal.hide()
  }

  return (
    <AdaptiveModal
      keepMounted={false}
      opened={modal.visible}
      onClose={handleCancel}
      title={t('Edit Model')}
      centered={true}
      w={456}
    >
      <Stack data-testid={TestId.settings.providerModelEditor} gap="md">
        {/* Model ID & NickName */}
        <Stack gap="xs">
          <Flex align="center" gap="lg">
            <Stack gap={0}>
              <Text>{t('Model ID')}</Text>
              <Text className="select-none h-0 overflow-hidden opacity-0">{t('Nickname')}</Text>
            </Stack>
            <TextInput
              data-testid={TestId.settings.providerModelEditorId}
              disabled={!isNew}
              flex={1}
              value={modelId}
              onChange={(e) => setModelId(e.currentTarget.value)}
            />
          </Flex>
          <Flex align="center" gap="lg">
            <Stack gap={0}>
              <Text className="select-none h-0 overflow-hidden opacity-0">{t('Model ID')}</Text>
              <Text>{t('Nickname')}</Text>
            </Stack>
            <TextInput
              data-testid={TestId.settings.providerModelEditorNickname}
              placeholder={String(t('optional') ?? 'optional')}
              flex={1}
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
            />
          </Flex>
        </Stack>

        {/* Model Type */}
        <Stack gap="xs">
          <Text fw="600">{t('Model Type')}</Text>
          <AdaptiveSelect
            classNames={{ dropdown: 'pointer-events-auto' }}
            comboboxProps={{ withinPortal: false }}
            allowDeselect={false}
            styles={{
              label: {
                fontWeight: 400,
              },
            }}
            data={typeOptions}
            value={type}
            onChange={(v) => setType(v as ProviderModelInfo['type'])}
          />
        </Stack>

        {/* Capabilities */}
        {type === 'chat' && (
          <Stack gap="xs">
            <Text fw="600">{t('Capabilities')}</Text>
            <Flex align="center" gap="md">
              <Checkbox
                flex={1}
                label={t('Vision')}
                checked={capabilities?.includes('vision')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'vision'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'vision') || [])])
                  }
                }}
              />
              <Checkbox
                flex={1}
                label={t('Reasoning')}
                checked={capabilities?.includes('reasoning')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'reasoning'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'reasoning') || [])])
                  }
                }}
              />
              <Checkbox
                data-testid={TestId.settings.providerModelEditorToolUse}
                flex={1}
                label={t('Tool use')}
                checked={capabilities?.includes('tool_use')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'tool_use'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'tool_use') || [])])
                  }
                }}
              />
            </Flex>
          </Stack>
        )}

        {/* Context Window and Max Output */}
        {type === 'chat' && canUseStrata && (
          <Checkbox
            label="Strata Thinking control"
            description="Enable Off / Low / Medium / High for a Strata endpoint. Default uses the server setting."
            checked={reasoningControl === 'strata'}
            onChange={(event) => setReasoningControl(event.currentTarget.checked ? 'strata' : undefined)}
          />
        )}
        <Stack gap="xs">
          <Text fw="600">{t('Advanced Settings')}</Text>
          <Flex gap="md">
            <Stack gap="xs" flex={1}>
              <Text size="sm">{t('Context Window')}</Text>
              <NumberInput
                placeholder={String(t('e.g. 128000'))}
                value={contextWindow}
                onChange={(value) => setContextWindow(typeof value === 'number' ? value : undefined)}
                min={1}
                max={10_000_000}
                step={1000}
                thousandSeparator=","
                clampBehavior="strict"
              />
            </Stack>
            <Stack gap="xs" flex={1}>
              <Text size="sm">{t('Max Output Tokens')}</Text>
              <NumberInput
                placeholder={String(t('e.g. 4096'))}
                value={maxOutput}
                onChange={(value) => setMaxOutput(typeof value === 'number' ? value : undefined)}
                min={1}
                max={1_000_000}
                step={100}
                thousandSeparator=","
                clampBehavior="strict"
              />
            </Stack>
          </Flex>
        </Stack>

        {/* Conversation cache discovered from the server's /props. Read-only: it
            records what the engine supports, and stays until a later detection
            replaces it. */}
        {conversationCache ? (
          <Stack gap={2}>
            <Text size="sm" fw="600">
              {t('Conversation cache')}
            </Text>
            <Text size="xs" c="dimmed">
              {describeConversationCache(conversationCache, t)}
            </Text>
          </Stack>
        ) : null}

        {detectState.error ? (
          <Text size="xs" c="chatbox-error" className="break-words">
            {`${t('Detection failed')}: ${detectState.error}`}
          </Text>
        ) : detectState.result ? (
          <Text size="xs" c="chatbox-success" className="break-words">
            {describeDetection(detectState.result, t)}
          </Text>
        ) : null}

        {testState.basicTest?.status === 'success' ? (
          <Text c="chatbox-success" size="xs">
            {t('Test successful')}
          </Text>
        ) : testState.basicTest?.status === 'error' ? (
          <Tooltip label={testState.basicTest.error} multiline maw={300} zIndex={3000} openOnTouch>
            <UnstyledButton
              type="button"
              c="chatbox-error"
              style={{ cursor: 'help', textAlign: 'left' }}
              className="inline-block"
            >
              {t('Test failed')}
            </UnstyledButton>
          </Tooltip>
        ) : null}
        <AdaptiveModal.Actions>
          <AdaptiveModal.CloseButton className="shrink-0" onClick={handleCancel} />
          <Button data-testid={TestId.settings.providerModelEditorDetect} variant="light" className="shrink-0" onClick={handleDetectModel}>
            {detectState.detecting ? <Loader size="xs" /> : t('Detect Model')}
          </Button>
          <Button variant="light" className="shrink-0" miw={110} onClick={handleTestModel}>
            {testState.testing && !basicTestDone ? <Loader size="xs" /> : t('Test Model')}
          </Button>
          <Button data-testid={TestId.settings.providerModelEditorSave} className="shrink-0" onClick={handleSave}>
            {t('Save')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
})

export default ModelEdit
