import type { ProviderModelInfo } from '@shared/types'
import { ModelRow } from './ModelRow'
import type { DetailModel } from './types'

export type QuickPick = {
  provider: { id: string; name: string }
  model: ProviderModelInfo
  name: string
  disabledReason?: string
}

export function QuickPickRows({
  picks,
  selectedProviderId,
  selectedModelId,
  isMobile,
  isFavorited,
  onSelect,
  onToggleFavorite,
  onShowMobileDetail,
  onDesktopDetailOpen,
  onDesktopDetailClose,
  onDisabledSelect,
}: {
  picks: QuickPick[]
  selectedProviderId?: string
  selectedModelId?: string
  isMobile: boolean
  isFavorited: (providerId: string, modelId: string) => boolean
  onSelect: (providerId: string, modelId: string) => void
  onToggleFavorite: (providerId: string, modelId: string) => void
  onShowMobileDetail: (detail: DetailModel) => void
  onDesktopDetailOpen: (key: string, detail: DetailModel, pricingLink: string | undefined, anchor: HTMLElement) => void
  onDesktopDetailClose: () => void
  onDisabledSelect: (modelId: string) => void
}) {
  if (picks.length === 0) return null
  return (
    <div className="py-1">
      {picks.map(({ provider, model, name, disabledReason }) => {
        const detail: DetailModel = {
          providerId: provider.id,
          providerName: provider.name,
          modelId: model.modelId,
          name,
          capabilities: model.capabilities,
          disabledReason,
        }
        const key = `quick/${provider.id}/${model.modelId}`
        return (
          <ModelRow
            key={key}
            detail={detail}
            providerModel={model}
            providerLabel={provider.name}
            selected={selectedProviderId === provider.id && selectedModelId === model.modelId}
            favorited={isFavorited(provider.id, model.modelId)}
            mobile={isMobile}
            onSelect={() => onSelect(provider.id, model.modelId)}
            onFavorite={() => onToggleFavorite(provider.id, model.modelId)}
            onShowDetail={() => onShowMobileDetail(detail)}
            onDesktopDetailOpen={(anchor) => onDesktopDetailOpen(key, detail, undefined, anchor)}
            onDesktopDetailClose={onDesktopDetailClose}
            onDisabledSelect={() => onDisabledSelect(detail.modelId)}
          />
        )
      })}
    </div>
  )
}
