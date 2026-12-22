import { ActionIcon, Flex, Text } from '@mantine/core'
import { AutomationAdjacentAttr, TestId } from '@shared/automation/testids'
import type { ProviderModelInfo } from '@shared/types'
import { IconBulb, IconCheck, IconEye, IconInfoCircle, IconLock, IconStar, IconStarFilled } from '@tabler/icons-react'
import clsx from 'clsx'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '../common/ScalableIcon'
import { ModelIcon } from '../icons/ModelIcon'
import { getModelLogoConfig } from '@/utils/modelLogo'
import { HOVER_CLASS, MOBILE_TAP_RESET_STYLE } from './constants'
import { SelectorProviderIcon } from './SelectorProviderIcon'
import type { DetailModel } from './types'

export function ModelRow({
  detail,
  providerModel,
  selected,
  favorited,
  locked,
  mobile,
  hideFavorite,
  brandedInset,
  providerLabel,
  onSelect,
  onFavorite,
  onShowDetail,
  onDisabledSelect,
}: {
  detail: DetailModel
  providerModel: ProviderModelInfo
  selected: boolean
  favorited: boolean
  locked?: boolean
  mobile?: boolean
  hideFavorite?: boolean
  brandedInset?: boolean
  providerLabel?: string
  onSelect: () => void
  onFavorite: () => void
  onShowDetail?: () => void
  onDesktopDetailOpen?: (anchor: HTMLElement) => void
  onDesktopDetailClose?: () => void
  onDisabledSelect?: () => void
}) {
  const { t } = useTranslation()
  const isDisabled = !!detail.disabledReason && !locked
  const handleRowAction = () => {
    if (isDisabled) {
      onDisabledSelect?.()
      // Desktop reveals the reason via the hover detail card; on mobile, open it on tap.
      if (mobile) onShowDetail?.()
      return
    }
    if (locked) {
      onShowDetail?.()
      return
    }
    onSelect()
  }
  const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handleRowAction()
  }
  return (
    <div
      data-testid={TestId.model.option}
      data-provider-id={detail.providerId}
      {...{ [AutomationAdjacentAttr.modelId]: detail.modelId }}
      data-selected={selected ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      aria-current={selected ? 'true' : undefined}
      aria-disabled={isDisabled}
      title={isDisabled ? detail.disabledReason : undefined}
      className={clsx(
        'group w-full flex items-center rounded-[10px] border-0 bg-transparent text-left cursor-pointer text-chatbox-tint-primary focus:outline-none focus-visible:outline-none',
        mobile
          ? clsx('min-h-11 pr-3 gap-2.5', brandedInset ? 'pl-4' : 'pl-3')
          : clsx('h-10 pr-2.5 gap-2', brandedInset ? 'pl-4' : 'pl-2.5'),
        HOVER_CLASS,
        isDisabled && 'opacity-50 cursor-not-allowed'
      )}
      style={mobile ? MOBILE_TAP_RESET_STYLE : undefined}
      onClick={handleRowAction}
      onKeyDown={handleRowKeyDown}
    >
      <span className={clsx('flex flex-shrink-0 items-center justify-center', mobile ? 'w-[18px]' : 'w-4')}>
        {selected && <ScalableIcon icon={IconCheck} size={mobile ? 18 : 16} className="text-chatbox-tint-primary" />}
      </span>
      <span
        className={clsx(
          'flex flex-shrink-0 items-center justify-center overflow-hidden',
          mobile ? 'h-[22px] w-[22px]' : 'h-5 w-5'
        )}
      >
        {getModelLogoConfig(detail.modelId) ? (
          <ModelIcon providerId={detail.providerId} modelId={detail.modelId} size={mobile ? 18 : 16} />
        ) : (
          <SelectorProviderIcon
            providerId={detail.providerId}
            providerName={detail.providerName}
            size={mobile ? 18 : 16}
          />
        )}
      </span>
      <Text
        data-testid={TestId.model.optionName}
        span
        size="13px"
        fw={400}
        lh={1.15}
        className="min-w-0 flex-shrink truncate"
      >
        {detail.name}
      </Text>
      <Flex align="center" gap={mobile ? 6 : 4} className="min-w-0 flex-shrink-0">
        {providerModel.capabilities?.includes('vision') && (
          <ScalableIcon
            icon={IconEye}
            size={mobile ? 16 : 14}
            aria-label={t('Vision') as string}
            className="text-chatbox-tint-tertiary"
          />
        )}
        {providerModel.capabilities?.includes('reasoning') && (
          <ScalableIcon
            icon={IconBulb}
            size={mobile ? 16 : 14}
            aria-label={t('Reasoning') as string}
            className="text-chatbox-tint-tertiary"
          />
        )}
        {mobile && (
          <ActionIcon
            aria-label={t('Model details') as string}
            variant="transparent"
            size="sm"
            className="text-chatbox-tint-tertiary hover:text-chatbox-tint-secondary"
            onClick={(event) => {
              event.stopPropagation()
              onShowDetail?.()
            }}
          >
            <ScalableIcon icon={IconInfoCircle} size={15} />
          </ActionIcon>
        )}
      </Flex>
      <Flex align="center" gap={4} ml="auto" className="flex-shrink-0">
        {providerLabel && (
          <Text span size="xs" c="chatbox-tertiary" className="truncate max-w-[96px]">
            {providerLabel}
          </Text>
        )}
        {locked && <ScalableIcon icon={IconLock} size={mobile ? 16 : 15} className="text-chatbox-tint-tertiary" />}
        {!hideFavorite && (
          <ActionIcon
            aria-label={favorited ? t('Remove from favorites') : t('Add to favorites')}
            variant="transparent"
            size="sm"
            className={
              favorited
                ? 'text-amber-500'
                : clsx(
                    'text-chatbox-tint-tertiary hover:text-amber-500',
                    !mobile && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                  )
            }
            onClick={(event) => {
              event.stopPropagation()
              onFavorite()
            }}
          >
            <ScalableIcon icon={favorited ? IconStarFilled : IconStar} size={mobile ? 18 : 14} />
          </ActionIcon>
        )}
      </Flex>
    </div>
  )
}
