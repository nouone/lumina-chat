import { IconStar, IconStarFilled } from '@tabler/icons-react'
import clsx from 'clsx'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '../common/ScalableIcon'
import { HOVER_CLASS, SELECTED_CLASS } from './constants'
import { SelectorProviderIcon } from './SelectorProviderIcon'

export type ProviderChip = { key: string; id: string; name: string }

const CHIP_CLASS =
  'flex flex-shrink-0 items-center gap-1.5 rounded-[10px] border-0 bg-transparent px-2 py-1 text-xs text-chatbox-tint-secondary cursor-pointer focus:outline-none focus-visible:outline-none'

export function ProviderChips({
  chips,
  value,
  onChange,
  favoriteActive,
  onToggleFavorite,
}: {
  chips: ProviderChip[]
  value: string | null
  onChange: (key: string | null) => void
  favoriteActive?: boolean
  onToggleFavorite?: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 pb-2">
        {chips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            title={chip.name}
            className={clsx(CHIP_CLASS, value === chip.key ? SELECTED_CLASS : HOVER_CLASS)}
            onClick={() => onChange(value === chip.key ? null : chip.key)}
          >
            <span className="flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center overflow-hidden rounded-[3px] [&_img]:h-full [&_img]:w-full [&_img]:rounded-none [&_img]:object-cover [&_svg]:h-full [&_svg]:w-full">
              <SelectorProviderIcon providerId={chip.id} providerName={chip.name} size={14} />
            </span>
            {chip.name}
          </button>
        ))}
        <div className="flex w-full items-center justify-center gap-x-3">
          <button
            type="button"
            className={clsx(CHIP_CLASS, value === null && !favoriteActive ? SELECTED_CLASS : HOVER_CLASS)}
            onClick={() => onChange(null)}
          >
            {t('Recent')}
          </button>
          {onToggleFavorite && (
            <button
              type="button"
              aria-label={t('Favorite') as string}
              aria-pressed={favoriteActive}
              className={clsx(CHIP_CLASS, favoriteActive ? SELECTED_CLASS : HOVER_CLASS)}
              onClick={onToggleFavorite}
            >
              <ScalableIcon icon={favoriteActive ? IconStarFilled : IconStar} size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="mx-4 border-0 border-t border-solid border-chatbox-border-primary" />
    </>
  )
}
