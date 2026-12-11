import {
  ActionIcon,
  Box,
  Button,
  Collapse,
  Flex,
  NumberInput,
  Select,
  SimpleGrid,
  Slider,
  Stack,
  Text,
  Textarea,
  TextInput,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import {
  IconAdjustments,
  IconAdjustmentsHorizontal,
  IconAlertTriangle,
  IconArrowsLeftRight,
  IconArrowsMaximize,
  IconAspectRatio,
  IconBan,
  IconCheck,
  IconChevronDown,
  IconDeviceFloppy,
  IconDice5,
  IconHistory,
  IconInfoCircle,
  IconPhoto,
  IconRestore,
  IconSparkles,
  IconX,
} from '@tabler/icons-react'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { setEsrganPreferences, useEsrganPreferences } from '@/packages/esrgan-preferences'
import { localEsrganStatus } from '@/stores/imageGenerationActions'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BUILT_IN_PRESET_NAMES,
  builtInPresetValues,
  CUSTOM_RATIO,
  dimensionStepForFlavor,
  HIRES_OFF,
  IMAGE_PARAMETER,
  isHiresEnabled,
  RANDOM_SEED,
  snapDimensions,
  type ImageModelFlavor,
  type ImageParameterDefinition,
  type ImageParameterValues,
} from '@shared/image-parameters'

export interface ImageSettingsPanelProps {
  /** Resolved, capability-driven definitions; only these are rendered. */
  definitions: readonly ImageParameterDefinition[]
  values: ImageParameterValues
  onChange: (key: string, value: string | number | undefined) => void
  onReset: () => void
  /** Reference images attached to the draft; gates requiresReferences controls. */
  referenceImageCount?: number
  /** Last generation's seed when it is reusable (>= 0); enables Reuse Last Seed. */
  reuseSeed?: number
  onReuseSeed?: () => void
  /** Renders the close button and enables Esc-to-close. */
  onClose?: () => void
  /** Selected model flavor, for built-in presets and hints. */
  flavor?: ImageModelFlavor
  /** Pending "Apply recommended settings" offer after a model switch. */
  recommendation?: { label: string; hint?: string } | null
  onApplyRecommendation?: () => void
  onDismissRecommendation?: () => void
  /** User-saved presets (localStorage-backed by the parent). */
  userPresets?: { name: string; values: ImageParameterValues }[]
  onApplyPreset?: (values: ImageParameterValues) => void
  onSavePreset?: (name: string) => void
  /** Mobile layout: single column, full height (rendered inside a bottom sheet). */
  compact?: boolean
}

/** Section grouping for the unified parameter keys; unknown keys fall to Advanced. */
const SECTION_ORDER = ['Prompt', 'Size', 'Sampling', 'Upscale', 'Variation', 'Advanced', 'Output'] as const

const SECTION_KEYS: Record<string, readonly string[]> = {
  Prompt: [IMAGE_PARAMETER.negativePrompt],
  Size: [IMAGE_PARAMETER.aspectRatio, IMAGE_PARAMETER.width, IMAGE_PARAMETER.height],
  Sampling: [
    IMAGE_PARAMETER.sampleSteps,
    IMAGE_PARAMETER.sampler,
    IMAGE_PARAMETER.scheduler,
    IMAGE_PARAMETER.cfgScale,
    IMAGE_PARAMETER.distilledGuidance,
  ],
  Upscale: [
    IMAGE_PARAMETER.hiresUpscaler,
    IMAGE_PARAMETER.hiresScale,
    IMAGE_PARAMETER.hiresDenoise,
    IMAGE_PARAMETER.hiresSteps,
  ],
  Variation: [IMAGE_PARAMETER.seed, IMAGE_PARAMETER.batchCount],
  Advanced: [IMAGE_PARAMETER.clipSkip],
  Output: [IMAGE_PARAMETER.outputFormat, IMAGE_PARAMETER.outputCompression],
}

/** Paired fields rendered as two-column rows; the W/H pair carries a swap control. */
const PAIRED_KEYS: readonly (readonly [string, string])[] = [
  [IMAGE_PARAMETER.width, IMAGE_PARAMETER.height],
  [IMAGE_PARAMETER.sampler, IMAGE_PARAMETER.scheduler],
  [IMAGE_PARAMETER.seed, IMAGE_PARAMETER.batchCount],
  [IMAGE_PARAMETER.outputFormat, IMAGE_PARAMETER.outputCompression],
]

const SECTION_ICONS: Record<string, ReactNode> = {
  Prompt: <IconBan size={14} stroke={1.75} />,
  Size: <IconAspectRatio size={14} stroke={1.75} />,
  Sampling: <IconAdjustments size={14} stroke={1.75} />,
  Upscale: <IconArrowsMaximize size={14} stroke={1.75} />,
  Variation: <IconDice5 size={14} stroke={1.75} />,
  Advanced: <IconAdjustmentsHorizontal size={14} stroke={1.75} />,
  Output: <IconPhoto size={14} stroke={1.75} />,
}

/*
 * Theme tokens. Everything below reads the app's --chatbox-* variables (which the
 * theme hook rewrites at runtime), never Mantine's fixed dark palette, so the panel
 * follows whatever theme and accent the user picked.
 */
const SURFACE = 'var(--chatbox-background-secondary)'
const FIELD_BG = 'var(--chatbox-background-primary)'
const BORDER = 'var(--chatbox-border-primary)'
const INK = 'var(--chatbox-tint-primary)'
const SOFT_INK = 'var(--chatbox-tint-secondary)'
const MUTED = 'var(--chatbox-tint-tertiary)'
const BRAND = 'var(--chatbox-tint-brand)'

/** Shared input look: recessed field on the raised panel surface. */
const inputStyles = {
  input: {
    background: FIELD_BG,
    borderColor: BORDER,
    color: INK,
    fontSize: 13,
  } as CSSProperties,
}

const iconButtonStyle: CSSProperties = { color: MUTED }

/** Final edge above which the hires refine pass gets slow enough to warn about. */
const HIRES_WARN_EDGE = 2560

/** Tooltips float above the settings popover (z 400) and anything around it. */
const TOOLTIP_Z = 10000

/** Select inputs: themed field plus a themed option list. */
const selectStyles = {
  ...inputStyles,
  dropdown: {
    background: FIELD_BG,
    border: `1px solid ${BORDER}`,
    borderRadius: 10,
    boxShadow: '0 12px 32px rgb(0 0 0 / 0.35)',
    padding: 4,
  } as CSSProperties,
  option: { fontSize: 13, borderRadius: 6, color: INK } as CSSProperties,
}

/*
 * Option lists render inside the panel (no portal), so a click on an option is
 * not an "outside click" that closes the popover. Fixed positioning lets the
 * list escape the panel's scroll area instead of being clipped by it.
 */
const selectComboboxProps = {
  withinPortal: false,
  floatingStrategy: 'fixed' as const,
  zIndex: 500,
  offset: 4,
}

/** Keys rendered as slider + number box; the slider covers the useful range, the box accepts anything valid. */
const SLIDER_RANGES: Record<string, { min: number; max: number; step: number }> = {
  [IMAGE_PARAMETER.sampleSteps]: { min: 1, max: 60, step: 1 },
  [IMAGE_PARAMETER.cfgScale]: { min: 1, max: 15, step: 0.5 },
  [IMAGE_PARAMETER.hiresScale]: { min: 1, max: 4, step: 0.25 },
  [IMAGE_PARAMETER.hiresDenoise]: { min: 0, max: 1, step: 0.05 },
}

/** One-line plain-English explanations, shown in a tooltip on every label. */
const FIELD_TIPS: Record<string, string> = {
  negativePrompt: 'Things to keep out of the image.',
  aspectRatio: 'The shape of the output image.',
  width: 'Image width in pixels.',
  height: 'Image height in pixels.',
  sampleSteps: 'How many refinement passes the sampler performs. More steps take longer.',
  sampler: 'The algorithm that produces the image.',
  scheduler: 'The noise schedule used while sampling.',
  cfgScale: 'How strictly the image follows the prompt.',
  distilledGuidance: 'Guidance strength for distilled models.',
  seed: 'Starting noise value. Same seed and settings reproduce the image.',
  batchCount: 'How many images to generate per request.',
  clipSkip: 'How many text-encoder layers to skip. The default follows the model.',
  denoiseStrength: 'How strongly a reference image influences the result.',
  loraName: 'An extra style or detail model layered on the base model.',
  loraStrength: 'How strongly the LoRA applies.',
  outputFormat: 'File format of the saved image.',
  outputCompression: 'Compression quality for JPEG and WebP output.',
  hiresUpscaler:
    'Renders at the base size, upscales, then refines in a second pass. Model upscalers (ESRGAN) keep the most detail; Latent is fastest.',
  hiresScale: 'How much larger the final image is than the base size.',
  hiresDenoise: 'How much the second pass may repaint. 0.3–0.5 adds detail; higher can change the composition.',
  hiresSteps: 'Sampling steps for the second pass. 0 reuses the base step count.',
}

/**
 * Info tooltip portaled to document.body with position: fixed and a z-index
 * above the panel, so the panel's scroll container never clips it. Opens on
 * hover and keyboard focus, closes on Escape and mouseleave/blur.
 */
function InfoTip({ label, testId }: { label: string; testId: string }) {
  const [open, setOpen] = useState(false)
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const referenceRef = useRef<HTMLSpanElement | null>(null)
  const floatingRef = useRef<HTMLDivElement | null>(null)

  // Manual fixed positioning with flip and shift so the tooltip stays on
  // screen; position: fixed keeps it above the panel's scroll container.
  const positionFloating = useCallback(() => {
    const reference = referenceRef.current
    const floating = floatingRef.current
    if (!reference || !floating) return
    const referenceRect = reference.getBoundingClientRect()
    const width = floating.offsetWidth || 200
    const height = floating.offsetHeight || 32
    let top = referenceRect.top - height - 6
    if (top < 4) top = referenceRect.bottom + 6
    let left = referenceRect.left + referenceRect.width / 2 - width / 2
    left = Math.min(Math.max(4, left), Math.max(4, window.innerWidth - width - 4))
    floating.style.top = `${top}px`
    floating.style.left = `${left}px`
  }, [])

  const openTip = () => {
    clearTimeout(openTimer.current)
    openTimer.current = setTimeout(() => setOpen(true), 150)
  }
  const closeTip = () => {
    clearTimeout(openTimer.current)
    setOpen(false)
  }

  useEffect(() => {
    if (!open) return
    positionFloating()
    window.addEventListener('resize', positionFloating)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', positionFloating)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, positionFloating])

  return (
    <>
      <span
        ref={referenceRef}
        onMouseEnter={openTip}
        onMouseLeave={closeTip}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        data-testid={testId}
        style={{ display: 'inline-flex', cursor: 'help', color: MUTED, opacity: 0.8 }}
      >
        <IconInfoCircle size={13} stroke={1.75} />
      </span>
      {open &&
        createPortal(
          <div
            ref={floatingRef}
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              zIndex: TOOLTIP_Z,
              maxWidth: 260,
              background: FIELD_BG,
              border: `1px solid ${BORDER}`,
              borderRadius: 8,
              padding: '6px 10px',
              boxShadow: '0 8px 24px rgb(0 0 0 / 0.3)',
              pointerEvents: 'none',
            }}
            role="tooltip"
            data-testid={`${testId}-tip`}
          >
            <Text size="xs" style={{ color: SOFT_INK, lineHeight: 1.4 }}>
              {label}
            </Text>
          </div>,
          document.body
        )}
    </>
  )
}

function isApplicable(definition: ImageParameterDefinition, values: ImageParameterValues, referenceImageCount: number): boolean {
  if (definition.requiresReferences && referenceImageCount === 0) return false
  if (definition.dependsOn) {
    const dependency = values[definition.dependsOn]
    if (dependency === undefined || dependency === '' || dependency === 0 || dependency === HIRES_OFF) return false
  }
  return true
}

function isModified(definition: ImageParameterDefinition, value: string | number | undefined): boolean {
  if (definition.defaultValue === undefined) return false
  return value !== undefined && value !== definition.defaultValue
}

interface FieldLabelProps {
  definition: ImageParameterDefinition
  modified: boolean
  onResetField: () => void
}

/** Consistent label styling: same weight and size, tooltip, and a per-field reset. */
function FieldLabel({ definition, modified, onResetField }: FieldLabelProps) {
  const { t } = useTranslation()
  const tip = FIELD_TIPS[definition.key]
  return (
    <Flex align="center" justify="space-between" gap={6} mb={6} mih={18}>
      <Flex align="center" gap={5} style={{ minWidth: 0 }}>
        <Text size="xs" fw={500} style={{ color: SOFT_INK }} truncate>
          {t(definition.label)}
        </Text>
        {modified && (
          <span
            aria-hidden
            style={{ width: 5, height: 5, borderRadius: '50%', background: BRAND, flexShrink: 0 }}
          />
        )}
        {tip && <InfoTip label={tip} testId={`image-setting-tip-${definition.key}`} />}
      </Flex>
      {modified && (
        <Tooltip label={t('Reset to default')} withArrow openDelay={300} zIndex={TOOLTIP_Z}>
          <ActionIcon
            size={18}
            variant="subtle"
            color="gray"
            radius="sm"
            aria-label={t('Reset to default')}
            onClick={onResetField}
            data-testid={`image-setting-reset-${definition.key}`}
            style={iconButtonStyle}
          >
            <IconRestore size={12} stroke={1.75} />
          </ActionIcon>
        </Tooltip>
      )}
    </Flex>
  )
}

/**
 * Settings for the gallery's Upscale (ESRGAN) button when the in-app upscaler is
 * installed: which model to use and how much natural texture to blend back in.
 * Hidden when no local model exists (the button then uses the image server).
 */
function EsrganButtonSettings() {
  const { t } = useTranslation()
  const preferences = useEsrganPreferences()
  const [models, setModels] = useState<string[] | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    void localEsrganStatus().then((status) => {
      if (!cancelled) setModels(status?.available ? status.models : [])
    })
    return () => {
      cancelled = true
    }
  }, [])
  if (!models?.length) return null
  const model = preferences.model && models.includes(preferences.model) ? preferences.model : models[0]
  return (
    <Stack gap={14} pt={4} data-testid="image-settings-esrgan">
      <Text size="xs" fw={600} style={{ color: SOFT_INK }}>
        {t('Upscale button (in-app ESRGAN)')}
      </Text>
      <Stack gap={0}>
        <Flex align="center" gap={5} mb={6}>
          <Text size="xs" fw={500} style={{ color: SOFT_INK }}>
            {t('Model')}
          </Text>
          <InfoTip
            label={t(
              'RealESRGAN smooths skin; photo models such as 4x-UltraSharp or NMKD Siax keep more texture. Add models with scripts/convert-esrgan-onnx.py.'
            )}
            testId="image-setting-tip-esrganModel"
          />
        </Flex>
        <Select
          size="sm"
          radius="md"
          styles={selectStyles}
          comboboxProps={selectComboboxProps}
          aria-label={t('Model')}
          value={model}
          data={models}
          allowDeselect={false}
          onChange={(next) => next && setEsrganPreferences({ model: next })}
          data-testid="image-setting-esrganModel"
        />
      </Stack>
      <Stack gap={0}>
        <Flex align="center" gap={5} mb={6}>
          <Text size="xs" fw={500} style={{ color: SOFT_INK }}>
            {t('Texture')}
          </Text>
          <InfoTip
            label={t(
              'Blends a plain resize back in to restore natural skin and fabric texture. 0.2–0.35 suits portraits; 0 is the pure ESRGAN result.'
            )}
            testId="image-setting-tip-esrganTexture"
          />
        </Flex>
        <Flex gap={12} align="center">
          <Box style={{ flex: 1 }}>
            <Slider
              size="sm"
              color="chatbox-brand"
              label={null}
              min={0}
              max={0.6}
              step={0.05}
              value={preferences.texture}
              onChange={(next) => setEsrganPreferences({ texture: next })}
              aria-label={t('Texture')}
              data-testid="image-setting-esrganTexture-slider"
              styles={{
                track: { '--slider-track-bg': BORDER } as CSSProperties,
                thumb: { borderWidth: 2, background: INK, borderColor: 'var(--chatbox-background-brand-primary)' },
              }}
            />
          </Box>
          <Text size="sm" w={44} ta="right" style={{ color: INK, fontVariantNumeric: 'tabular-nums' }}>
            {preferences.texture.toFixed(2)}
          </Text>
        </Flex>
      </Stack>
    </Stack>
  )
}

/**
 * Capability-driven generation settings for the Image Creator.
 *
 * Every control comes from the resolved parameter definitions, so unsupported
 * parameters are never shown and never sent. Fields are grouped into labeled,
 * collapsible sections with paired two-column rows; settings persist per
 * provider and model through the parent's onChange/onReset handlers.
 */
export function ImageSettingsPanel({
  definitions,
  values,
  onChange,
  onReset,
  referenceImageCount = 0,
  reuseSeed,
  onReuseSeed,
  onClose,
  flavor = 'unknown',
  recommendation,
  onApplyRecommendation,
  onDismissRecommendation,
  userPresets,
  onApplyPreset,
  onSavePreset,
  compact = false,
}: ImageSettingsPanelProps) {
  const { t } = useTranslation()
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    Prompt: true,
    Size: true,
    Sampling: true,
    Upscale: true,
    Variation: true,
    Advanced: false,
    Output: true,
  })
  const [savingPreset, setSavingPreset] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [activePreset, setActivePreset] = useState<string | undefined>(undefined)

  // Local string drafts for the resolution inputs: free typing, commit only on
  // blur/Enter. Kept in sync while the inputs are not focused.
  const widthDraftRef = useRef<string>('')
  const heightDraftRef = useRef<string>('')
  const widthFocusedRef = useRef(false)
  const heightFocusedRef = useRef(false)
  const [widthDraft, setWidthDraft] = useState<string>('')
  const [heightDraft, setHeightDraft] = useState<string>('')

  useEffect(() => {
    if (!onClose) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const applicable = definitions.filter((definition) => isApplicable(definition, values, referenceImageCount))

  /** Distilled guidance applies only to Flux-family models (incl. turbo/lightning). */
  const isFlux = flavor === 'flux' || flavor === 'turbo' || flavor === 'lightning'
  const visibleApplicable = applicable.filter((definition) => {
    if (definition.key === IMAGE_PARAMETER.distilledGuidance) return isFlux
    return true
  })

  const sections = SECTION_ORDER.map((name) => ({
    name,
    fields: visibleApplicable.filter((definition) => SECTION_KEYS[name]?.includes(definition.key)),
  })).filter((section) => section.fields.length > 0)
  const knownKeys = new Set(Object.values(SECTION_KEYS).flat())
  const extras = visibleApplicable.filter((definition) => !knownKeys.has(definition.key))
  const advancedSection = sections.find((section) => section.name === 'Advanced')
  if (extras.length && advancedSection) {
    advancedSection.fields.push(...extras)
  } else if (extras.length) {
    sections.push({ name: 'Advanced', fields: extras })
  }

  const byKey = new Map(applicable.map((definition) => [definition.key, definition]))
  const ratioValue = typeof values[IMAGE_PARAMETER.aspectRatio] === 'string' ? (values[IMAGE_PARAMETER.aspectRatio] as string) : 'auto'
  const committedWidth = typeof values[IMAGE_PARAMETER.width] === 'number' ? (values[IMAGE_PARAMETER.width] as number) : undefined
  const committedHeight = typeof values[IMAGE_PARAMETER.height] === 'number' ? (values[IMAGE_PARAMETER.height] as number) : undefined

  // Keep drafts in sync with committed values while untouched.
  if (!widthFocusedRef.current && committedWidth !== undefined && widthDraft !== String(committedWidth)) {
    widthDraftRef.current = String(committedWidth)
    setWidthDraft(String(committedWidth))
  }
  if (!widthFocusedRef.current && committedWidth === undefined && widthDraft !== '') {
    widthDraftRef.current = ''
    setWidthDraft('')
  }
  if (!heightFocusedRef.current && committedHeight !== undefined && heightDraft !== String(committedHeight)) {
    heightDraftRef.current = String(committedHeight)
    setHeightDraft(String(committedHeight))
  }
  if (!heightFocusedRef.current && committedHeight === undefined && heightDraft !== '') {
    heightDraftRef.current = ''
    setHeightDraft('')
  }

  const step = dimensionStepForFlavor(flavor)
  const widthDef = byKey.get(IMAGE_PARAMETER.width)
  const heightDef = byKey.get(IMAGE_PARAMETER.height)
  const commitDimensions = (rawWidth: string, rawHeight: string) => {
    const parsedWidth = rawWidth.trim() === '' ? undefined : Number(rawWidth)
    const parsedHeight = rawHeight.trim() === '' ? undefined : Number(rawHeight)
    const snapped = snapDimensions(parsedWidth, parsedHeight, step, {
      minWidth: widthDef?.min,
      maxWidth: widthDef?.max,
      minHeight: heightDef?.min,
      maxHeight: heightDef?.max,
    })
    onChange(IMAGE_PARAMETER.width, snapped.width)
    onChange(IMAGE_PARAMETER.height, snapped.height)
    onChange(IMAGE_PARAMETER.aspectRatio, CUSTOM_RATIO)
    widthDraftRef.current = String(snapped.width)
    heightDraftRef.current = String(snapped.height)
    setWidthDraft(String(snapped.width))
    setHeightDraft(String(snapped.height))
  }

  const swapDimensions = () => {
    const width = widthDraftRef.current !== '' ? Number(widthDraftRef.current) : committedWidth
    const height = heightDraftRef.current !== '' ? Number(heightDraftRef.current) : committedHeight
    widthDraftRef.current = height !== undefined ? String(height) : ''
    heightDraftRef.current = width !== undefined ? String(width) : ''
    setWidthDraft(widthDraftRef.current)
    setHeightDraft(heightDraftRef.current)
    onChange(IMAGE_PARAMETER.height, width)
    onChange(IMAGE_PARAMETER.width, height)
    if (ratioValue !== 'auto') onChange(IMAGE_PARAMETER.aspectRatio, CUSTOM_RATIO)
  }

  const randomizeSeed = () => {
    onChange(IMAGE_PARAMETER.seed, Math.floor(Math.random() * 2147483647))
  }

  const applyPreset = (name: string, preset: ImageParameterValues | undefined) => {
    if (!preset) return
    setActivePreset(name)
    onApplyPreset?.(preset)
  }

  const renderControl = (definition: ImageParameterDefinition) => {
    const key = definition.key
    const value = values[key]
    const label = (
      <FieldLabel
        definition={definition}
        modified={isModified(definition, value)}
        onResetField={() => onChange(key, definition.defaultValue)}
      />
    )

    if (key === IMAGE_PARAMETER.negativePrompt) {
      return (
        <Stack key={key} gap={0} data-testid={`image-setting-wrap-${key}`}>
          {label}
          <Textarea
            size="sm"
            radius="md"
            styles={inputStyles}
            autosize
            minRows={2}
            maxRows={6}
            aria-label={t(definition.label)}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(key, event.target.value || undefined)}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    if (key === IMAGE_PARAMETER.aspectRatio) {
      return (
        <Stack key={key} gap={0}>
          {label}
          <Select
            size="sm"
            radius="md"
            styles={selectStyles}
            comboboxProps={selectComboboxProps}
            maxDropdownHeight={260}
            aria-label={t(definition.label)}
            value={typeof value === 'string' ? value : 'auto'}
            data={definition.values ? [...definition.values] : []}
            onChange={(next) => {
              const nextRatio = next || undefined
              onChange(key, nextRatio)
              if (nextRatio && nextRatio !== CUSTOM_RATIO) {
                // Choosing a ratio preset fills both dimension inputs.
                const base = 1024
                const match = /^(\d+):(\d+)$/.exec(nextRatio)
                if (match) {
                  const rw = Number(match[1])
                  const rh = Number(match[2])
                  const snapped = snapDimensions(
                    (base * rw) / rh,
                    base,
                    step,
                    { minWidth: widthDef?.min, maxWidth: widthDef?.max, minHeight: heightDef?.min, maxHeight: heightDef?.max }
                  )
                  widthDraftRef.current = String(snapped.width)
                  heightDraftRef.current = String(snapped.height)
                  setWidthDraft(String(snapped.width))
                  setHeightDraft(String(snapped.height))
                  onChange(IMAGE_PARAMETER.width, snapped.width)
                  onChange(IMAGE_PARAMETER.height, snapped.height)
                }
              }
            }}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    if (key === IMAGE_PARAMETER.width || key === IMAGE_PARAMETER.height) {
      const isWidth = key === IMAGE_PARAMETER.width
      const draft = isWidth ? widthDraft : heightDraft
      const focusedRef = isWidth ? widthFocusedRef : heightFocusedRef
      const draftRef = isWidth ? widthDraftRef : heightDraftRef
      return (
        <Stack key={key} gap={0} style={{ flex: 1, minWidth: 0 }}>
          {label}
          <NumberInput
            size="sm"
            radius="md"
            styles={inputStyles}
            aria-label={t(definition.label)}
            value={draft}
            min={definition.min}
            max={definition.max}
            step={step}
            clampBehavior="none"
            hideControls
            onFocus={() => {
              focusedRef.current = true
            }}
            onBlur={() => {
              focusedRef.current = false
              commitDimensions(widthDraftRef.current, heightDraftRef.current)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitDimensions(widthDraftRef.current, heightDraftRef.current)
                return
              }
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault()
                const delta = (event.shiftKey ? 8 : step) * (event.key === 'ArrowUp' ? 1 : -1)
                const current = Number(draftRef.current) || (isWidth ? committedWidth ?? 1024 : committedHeight ?? 1024)
                const nextValue = Math.max(definition.min ?? 1, current + delta)
                draftRef.current = String(nextValue)
                if (isWidth) setWidthDraft(String(nextValue))
                else setHeightDraft(String(nextValue))
              }
            }}
            onChange={(next) => {
              const text = typeof next === 'string' ? next : String(next ?? '')
              const digits = text.replace(/[^\d]/g, '')
              draftRef.current = digits
              if (isWidth) setWidthDraft(digits)
              else setHeightDraft(digits)
              if (digits !== '' && ratioValue !== CUSTOM_RATIO) onChange(IMAGE_PARAMETER.aspectRatio, CUSTOM_RATIO)
            }}
            placeholder={String(isWidth ? committedWidth ?? 1024 : committedHeight ?? 1024)}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    const sliderRange = SLIDER_RANGES[key]
    if (sliderRange) {
      const { min, max, step: sliderStep } = sliderRange
      const sliderValue = typeof value === 'number' ? Math.min(max, Math.max(min, value)) : undefined
      return (
        <Stack key={key} gap={0}>
          {label}
          <Flex gap={12} align="center">
            <Box style={{ flex: 1 }}>
              <Slider
                size="sm"
                color="chatbox-brand"
                // The value already shows in the box on the right; a floating
                // label would just cover the field label above.
                label={null}
                min={min}
                max={max}
                step={sliderStep}
                value={sliderValue ?? min}
                onChange={(next) => onChange(key, next)}
                aria-label={t(definition.label)}
                data-testid={`image-setting-${key}-slider`}
                styles={{
                  track: { '--slider-track-bg': BORDER } as CSSProperties,
                  thumb: { borderWidth: 2, background: INK, borderColor: 'var(--chatbox-background-brand-primary)' },
                }}
              />
            </Box>
            <Box w={68}>
              <NumberInput
                size="sm"
                radius="md"
                styles={inputStyles}
                aria-label={t(definition.label)}
                value={typeof value === 'number' ? value : ''}
                min={definition.min}
                max={definition.max}
                step={definition.step}
                clampBehavior="strict"
                hideControls
                onChange={(next) => {
                  const parsed = typeof next === 'number' ? next : Number(next)
                  onChange(key, next === '' || !Number.isFinite(parsed) ? undefined : parsed)
                }}
                data-testid={`image-setting-${key}`}
              />
            </Box>
          </Flex>
        </Stack>
      )
    }

    if (key === IMAGE_PARAMETER.seed) {
      return (
        <Stack key={key} gap={0}>
          {label}
          <Flex gap={4} align="center">
            <Box style={{ flex: 1 }}>
              <NumberInput
                size="sm"
                radius="md"
                styles={inputStyles}
                aria-label={t(definition.label)}
                value={value === RANDOM_SEED ? '' : typeof value === 'number' ? value : ''}
                placeholder={t('Random')}
                min={definition.min}
                max={definition.max}
                step={definition.step}
                clampBehavior="strict"
                hideControls
                onChange={(next) => {
                  const parsed = typeof next === 'number' ? next : Number(next)
                  onChange(key, next === '' || !Number.isFinite(parsed) ? undefined : parsed)
                }}
                data-testid={`image-setting-${key}`}
              />
            </Box>
            <Tooltip label={t('Randomize seed')} withArrow openDelay={300} zIndex={TOOLTIP_Z}>
              <ActionIcon
                size={36}
                variant="default"
                radius="md"
                onClick={randomizeSeed}
                aria-label={t('Randomize seed')}
                data-testid="image-settings-randomize-seed"
                style={{ background: FIELD_BG, borderColor: BORDER, color: SOFT_INK }}
              >
                <IconDice5 size={16} stroke={1.75} />
              </ActionIcon>
            </Tooltip>
            {reuseSeed !== undefined && onReuseSeed && (
              <Tooltip label={`${t('Reuse last seed')} (${reuseSeed})`} withArrow openDelay={300} zIndex={TOOLTIP_Z}>
                <ActionIcon
                  size={36}
                  variant="default"
                  radius="md"
                  onClick={onReuseSeed}
                  aria-label={t('Reuse last seed')}
                  data-testid="image-settings-reuse-seed"
                  style={{ background: FIELD_BG, borderColor: BORDER, color: SOFT_INK }}
                >
                  <IconHistory size={16} stroke={1.75} />
                </ActionIcon>
              </Tooltip>
            )}
          </Flex>
        </Stack>
      )
    }

    if (key === IMAGE_PARAMETER.clipSkip) {
      return (
        <Stack key={key} gap={0}>
          {label}
          <NumberInput
            size="sm"
            radius="md"
            styles={inputStyles}
            aria-label={t(definition.label)}
            value={value === -1 || value === undefined ? '' : typeof value === 'number' ? value : ''}
            placeholder={t('Default')}
            min={1}
            max={4}
            step={1}
            clampBehavior="strict"
            hideControls
            onChange={(next) => {
              const parsed = typeof next === 'number' ? next : Number(next)
              onChange(key, next === '' || !Number.isFinite(parsed) ? undefined : parsed)
            }}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    if (key === IMAGE_PARAMETER.outputCompression) {
      const format = values[IMAGE_PARAMETER.outputFormat]
      const disabled = typeof format !== 'string' || format === 'png'
      return (
        <Stack key={key} gap={0}>
          {label}
          <NumberInput
            size="sm"
            radius="md"
            styles={inputStyles}
            aria-label={t(definition.label)}
            value={typeof value === 'number' ? value : ''}
            min={definition.min}
            max={definition.max}
            step={definition.step}
            clampBehavior="strict"
            hideControls
            disabled={disabled}
            onChange={(next) => {
              const parsed = typeof next === 'number' ? next : Number(next)
              onChange(key, next === '' || !Number.isFinite(parsed) ? undefined : parsed)
            }}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    if (definition.kind === 'select') {
      return (
        <Stack key={key} gap={0}>
          {label}
          <Select
            size="sm"
            radius="md"
            styles={selectStyles}
            comboboxProps={selectComboboxProps}
            maxDropdownHeight={260}
            aria-label={t(definition.label)}
            value={typeof value === 'string' && value ? value : null}
            data={definition.values ? [...definition.values] : []}
            onChange={(next) => onChange(key, next || undefined)}
            nothingFoundMessage={t('No options')}
            data-testid={`image-setting-${key}`}
          />
        </Stack>
      )
    }

    return (
      <Stack key={key} gap={0}>
        {label}
        <NumberInput
          size="sm"
          radius="md"
          styles={inputStyles}
          aria-label={t(definition.label)}
          value={typeof value === 'number' ? value : ''}
          min={definition.min}
          max={definition.max}
          step={definition.step}
          clampBehavior="strict"
          hideControls
          onChange={(next) => {
            const parsed = typeof next === 'number' ? next : Number(next)
            onChange(key, next === '' || !Number.isFinite(parsed) ? undefined : parsed)
          }}
          data-testid={`image-setting-${key}`}
        />
      </Stack>
    )
  }

  const renderRows = (fields: readonly ImageParameterDefinition[]) => {
    const rendered = new Set<string>()
    const rows: ReactNode[] = []
    for (const definition of fields) {
      if (rendered.has(definition.key)) continue
      const pair = PAIRED_KEYS.find(([a, b]) => a === definition.key || b === definition.key)
      const partnerKey = pair ? (pair[0] === definition.key ? pair[1] : pair[0]) : undefined
      const partner = partnerKey ? byKey.get(partnerKey) : undefined
      if (partner && !rendered.has(partner.key)) {
        rendered.add(definition.key)
        rendered.add(partner.key)
        const cells = [renderControl(definition), renderControl(partner)]
        // The W/H pair renders Width | swap | Height with the swap between them.
        if (definition.key === IMAGE_PARAMETER.width && partner.key === IMAGE_PARAMETER.height) {
          rows.push(
            <Flex key={`pair-${definition.key}`} gap={8} align="flex-end">
              <Box style={{ flex: 1, minWidth: 0 }}>{cells[0]}</Box>
              <Tooltip label={t('Swap width and height')} withArrow openDelay={300} zIndex={TOOLTIP_Z}>
                <ActionIcon
                  size={36}
                  variant="subtle"
                  color="gray"
                  radius="md"
                  onClick={swapDimensions}
                  aria-label={t('Swap width and height')}
                  data-testid="image-settings-swap"
                  style={iconButtonStyle}
                >
                  <IconArrowsLeftRight size={15} stroke={1.75} />
                </ActionIcon>
              </Tooltip>
              <Box style={{ flex: 1, minWidth: 0 }}>{cells[1]}</Box>
            </Flex>
          )
          continue
        }
        rows.push(
          <SimpleGrid key={`pair-${definition.key}`} cols={compact ? 1 : 2} spacing={12} verticalSpacing={14}>
            {cells}
          </SimpleGrid>
        )
        continue
      }
      rendered.add(definition.key)
      rows.push(<Box key={definition.key}>{renderControl(definition)}</Box>)
    }
    return rows
  }

  const renderSection = (name: string, fields: readonly ImageParameterDefinition[], index: number) => {
    const open = openSections[name] ?? true
    return (
      <Box
        key={name}
        style={
          compact
            ? { borderTop: index === 0 ? undefined : `1px solid ${BORDER}`, padding: '12px 0' }
            : {
                // Card per section; cards flow into as many ~400px columns as fit.
                breakInside: 'avoid',
                display: 'inline-block',
                width: '100%',
                marginBottom: 14,
                padding: '10px 14px 14px',
                border: `1px solid ${BORDER}`,
                borderRadius: 12,
                background: 'color-mix(in srgb, var(--chatbox-background-primary), transparent 65%)',
              }
        }
      >
        <UnstyledButton
          onClick={() => setOpenSections((prev) => ({ ...prev, [name]: !open }))}
          data-testid={`image-settings-section-toggle-${name}`}
          aria-expanded={open}
          className="image-settings-section-toggle"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            padding: '4px 0',
            color: open ? INK : SOFT_INK,
          }}
        >
          <span style={{ display: 'inline-flex', color: open ? BRAND : MUTED }}>{SECTION_ICONS[name]}</span>
          <Text size="sm" fw={600} style={{ flex: 1, color: 'inherit' }}>
            {t(name)}
          </Text>
          <IconChevronDown
            size={14}
            stroke={1.75}
            style={{
              color: MUTED,
              transition: 'transform 150ms ease',
              transform: open ? 'rotate(0deg)' : 'rotate(-90deg)',
            }}
          />
        </UnstyledButton>
        <Collapse in={open} data-testid={`image-settings-section-${name}`}>
          <Stack gap={14} pt={10}>
            {renderRows(fields)}
            {/* Single resolved-size line under the size controls. */}
            {name === 'Upscale' && isHiresEnabled(values) && (
              <Text size="xs" style={{ color: MUTED }} data-testid="image-settings-upscaled-size">
                {t('Final size: {{width}} × {{height}}', { width: finalWidth, height: finalHeight })}
              </Text>
            )}
            {name === 'Upscale' && isHiresEnabled(values) && Math.max(finalWidth, finalHeight) > HIRES_WARN_EDGE && (
              <Flex
                gap={8}
                align="flex-start"
                p="8px 10px"
                data-testid="image-settings-upscale-warning"
                style={{
                  background: 'var(--chatbox-background-warning-secondary)',
                  border: '1px solid color-mix(in srgb, var(--chatbox-border-warning), transparent 60%)',
                  borderRadius: 8,
                }}
              >
                <IconAlertTriangle size={14} stroke={1.75} style={{ color: 'var(--chatbox-tint-warning)', flexShrink: 0, marginTop: 2 }} />
                <Text size="xs" style={{ color: SOFT_INK, lineHeight: 1.45 }}>
                  {t(
                    'The refine pass runs a full diffusion pass at this size, which can be very slow and run out of VRAM. Keep it around 2.5K or below, then use Upscale (ESRGAN) on the finished image to reach 4K.'
                  )}
                </Text>
              </Flex>
            )}
            {(name === 'Upscale' || (name === 'Output' && !hasUpscaleSection)) && <EsrganButtonSettings />}
            {name === 'Size' && ratioValue === 'auto' && (
              <Text size="xs" style={{ color: MUTED }} data-testid="image-settings-resolved-size">
                {t('Resolved: {{width}} × {{height}}', { width: resolvedWidth, height: resolvedHeight })}
              </Text>
            )}
          </Stack>
        </Collapse>
      </Box>
    )
  }

  // The single "Resolved: W × H" line replaces the per-input helper text.
  const resolvedWidth = committedWidth ?? 1024
  const resolvedHeight = committedHeight ?? 1024
  const hasUpscaleSection = sections.some((section) => section.name === 'Upscale')
  const hiresScale = typeof values[IMAGE_PARAMETER.hiresScale] === 'number' ? (values[IMAGE_PARAMETER.hiresScale] as number) : 2
  const finalWidth = Math.round(resolvedWidth * hiresScale)
  const finalHeight = Math.round(resolvedHeight * hiresScale)

  if (!visibleApplicable.length) return null

  const hasSizeSection = sections.some((section) => section.name === 'Size')

  const savePreset = () => {
    if (presetName.trim()) {
      onSavePreset?.(presetName.trim())
      setPresetName('')
    }
    setSavingPreset(false)
  }

  return (
    <Flex
      direction="column"
      data-testid="image-settings-panel"
      style={{
        width: compact ? '100%' : 'min(980px, 94vw)',
        maxHeight: compact ? undefined : 'min(82vh, 900px)',
        background: compact ? 'transparent' : SURFACE,
        color: INK,
      }}
    >
      {/* Header: title, model hint, close. Same surface as the body; a hairline separates them. */}
      <Flex
        align="center"
        justify="space-between"
        gap={8}
        px={compact ? 0 : 18}
        py={12}
        style={{ borderBottom: `1px solid ${BORDER}`, flexShrink: 0 }}
      >
        <Text size="sm" fw={600} style={{ color: INK }}>
          {t('Generation settings')}
        </Text>
        {onClose && (
          <ActionIcon
            size={26}
            variant="subtle"
            color="gray"
            radius="md"
            onClick={onClose}
            aria-label={t('Close')}
            data-testid="image-settings-close"
            style={iconButtonStyle}
          >
            <IconX size={15} stroke={1.75} />
          </ActionIcon>
        )}
      </Flex>

      {/* Scrolling body. Header and footer stay put without sticky tricks. */}
      <Box
        px={compact ? 0 : 18}
        pt={14}
        pb={4}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', scrollbarGutter: compact ? undefined : 'stable' }}
      >
        {/* Presets: one segmented control, user presets as chips, save as an icon. */}
        <Flex gap={8} wrap="wrap" align="center" mb={recommendation ? 12 : 4}>
          <Flex
            gap={2}
            p={3}
            style={{ background: FIELD_BG, border: `1px solid ${BORDER}`, borderRadius: 10 }}
            data-testid="image-settings-presets"
            role="group"
            aria-label={t('Presets')}
          >
            {BUILT_IN_PRESET_NAMES.map((name) => {
              const active = activePreset === name
              return (
                <UnstyledButton
                  key={name}
                  onClick={() => applyPreset(name, builtInPresetValues(name, flavor))}
                  data-testid={`image-settings-preset-${name}`}
                  aria-pressed={active}
                  style={{
                    padding: '5px 14px',
                    fontSize: 13,
                    fontWeight: active ? 600 : 500,
                    borderRadius: 7,
                    transition: 'background 120ms ease, color 120ms ease',
                    background: active ? 'var(--chatbox-background-brand-secondary)' : 'transparent',
                    color: active ? BRAND : SOFT_INK,
                  }}
                >
                  {t(name)}
                </UnstyledButton>
              )
            })}
          </Flex>
          {(userPresets ?? []).map((preset) => (
            <Button
              key={preset.name}
              size="compact-sm"
              radius="md"
              color="chatbox-brand"
              variant={activePreset === preset.name ? 'light' : 'subtle'}
              onClick={() => applyPreset(preset.name, preset.values)}
              data-testid={`image-settings-preset-${preset.name}`}
            >
              {preset.name}
            </Button>
          ))}
          {onSavePreset &&
            (savingPreset ? (
              <Flex gap={6} align="center">
                <TextInput
                  size="xs"
                  radius="md"
                  w={130}
                  autoFocus
                  placeholder={t('Preset name')}
                  styles={inputStyles}
                  value={presetName}
                  aria-label={t('Preset name')}
                  onChange={(event) => setPresetName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && presetName.trim()) savePreset()
                    if (event.key === 'Escape') {
                      event.stopPropagation()
                      setSavingPreset(false)
                    }
                  }}
                  data-testid="image-settings-preset-name"
                />
                <ActionIcon
                  size={28}
                  radius="md"
                  variant="light"
                  color="chatbox-brand"
                  onClick={savePreset}
                  aria-label={t('Save')}
                  data-testid="image-settings-preset-save"
                >
                  <IconCheck size={15} stroke={2} />
                </ActionIcon>
              </Flex>
            ) : (
              <Tooltip label={t('Save current as preset…')} withArrow openDelay={300} zIndex={TOOLTIP_Z}>
                <ActionIcon
                  size={32}
                  radius="md"
                  variant="subtle"
                  color="gray"
                  onClick={() => setSavingPreset(true)}
                  aria-label={t('Save current as preset…')}
                  data-testid="image-settings-preset-save-open"
                  style={iconButtonStyle}
                >
                  <IconDeviceFloppy size={16} stroke={1.75} />
                </ActionIcon>
              </Tooltip>
            ))}
        </Flex>

        {/* Recommendation offer after a model switch: a tinted callout, actions inline. */}
        {recommendation && (
          <Flex
            gap={10}
            align="center"
            p="10px 12px"
            mb={4}
            data-testid="image-settings-recommendation"
            style={{
              background: 'var(--chatbox-background-brand-secondary)',
              border: `1px solid color-mix(in srgb, var(--chatbox-brand), transparent 70%)`,
              borderRadius: 10,
            }}
          >
            <IconSparkles size={16} stroke={1.75} style={{ color: BRAND, flexShrink: 0 }} />
            <Box style={{ flex: 1, minWidth: 0 }}>
              <Text size="xs" fw={500} style={{ color: INK }}>
                {recommendation.label}
              </Text>
              {recommendation.hint && (
                <Text size="xs" style={{ color: MUTED }}>
                  {recommendation.hint}
                </Text>
              )}
            </Box>
            <Flex gap={4} style={{ flexShrink: 0 }}>
              <Button
                size="compact-sm"
                radius="md"
                variant="subtle"
                color="gray"
                onClick={onDismissRecommendation}
                data-testid="image-settings-recommendation-dismiss"
                style={{ color: SOFT_INK }}
              >
                {t('Dismiss')}
              </Button>
              <Button
                size="compact-sm"
                radius="md"
                variant="filled"
                color="chatbox-brand"
                onClick={onApplyRecommendation}
                data-testid="image-settings-recommendation-apply"
              >
                {t('Apply')}
              </Button>
            </Flex>
          </Flex>
        )}

        <Box style={compact ? undefined : { columnWidth: 400, columnGap: 14, paddingTop: 10 }}>
          {sections.map((section, index) => renderSection(section.name, section.fields, index))}
        </Box>

        {/* No Size section (provider ignores dimensions): keep the resolved line visible. */}
        {!hasSizeSection && ratioValue === 'auto' && (
          <Text size="xs" style={{ color: MUTED }} pb={12} data-testid="image-settings-resolved-size">
            {t('Resolved: {{width}} × {{height}}', { width: resolvedWidth, height: resolvedHeight })}
          </Text>
        )}
      </Box>

      {/* Footer */}
      <Flex
        justify="space-between"
        align="center"
        gap={8}
        px={compact ? 0 : 18}
        py={10}
        style={{ borderTop: `1px solid ${BORDER}`, flexShrink: 0 }}
      >
        <Button
          size="compact-sm"
          radius="md"
          variant="subtle"
          color="gray"
          leftSection={<IconRestore size={14} stroke={1.75} />}
          onClick={onReset}
          data-testid="image-settings-reset"
          style={{ color: SOFT_INK }}
        >
          {t('Reset to defaults')}
        </Button>
        {onClose && !compact && (
          <Button size="compact-sm" radius="md" px={16} color="chatbox-brand" onClick={onClose} data-testid="image-settings-done">
            {t('Done')}
          </Button>
        )}
      </Flex>
    </Flex>
  )
}
