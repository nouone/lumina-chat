import type { ProviderModelInfo } from '@shared/types'
import { ModelProviderEnum } from '@shared/types'
import { modelMatchesSearch } from './chatboxCatalog'
import { groupFavorites, providerKey } from './helpers'
import { ModelRow } from './ModelRow'
import type { DetailModel, FavoriteModel, FilteredProvider } from './types'

export function GenericProviderRows({
  favoriteOnly,
  hasChatboxCatalog,
  favoritedModels,
  genericProviders,
  providerFilter,
  showProviderLabel,
  search,
  selectedProviderId,
  selectedModelId,
  isMobile,
  modelFilter,
  modelDisabledCheck,
  isFavorited,
  onSelect,
  onToggleFavorite,
  onShowMobileDetail,
  onDesktopDetailOpen,
  onDesktopDetailClose,
  onDisabledSelect,
}: {
  favoriteOnly: boolean
  hasChatboxCatalog: boolean
  favoritedModels?: FavoriteModel[]
  genericProviders: FilteredProvider[]
  providerFilter?: string | null
  showProviderLabel?: boolean
  search: string
  selectedProviderId?: string
  selectedModelId?: string
  isMobile: boolean
  modelFilter?: (model: ProviderModelInfo, providerId?: string) => boolean
  modelDisabledCheck?: (model: ProviderModelInfo, providerId?: string) => string | undefined
  isFavorited: (providerId: string, modelId: string) => boolean
  onSelect: (providerId: string, modelId: string) => void
  onToggleFavorite: (providerId: string, modelId: string) => void
  onShowMobileDetail: (detail: DetailModel) => void
  onDesktopDetailOpen: (key: string, detail: DetailModel, pricingLink: string | undefined, anchor: HTMLElement) => void
  onDesktopDetailClose: () => void
  onDisabledSelect: (modelId: string) => void
}) {
  const source = favoriteOnly
    ? Object.entries(groupFavorites(favoritedModels))
    : genericProviders.map((p) => [p.id, { provider: p, models: [] }] as const)

  // One flat list. Providers that share a name are treated as one, and duplicate models are dropped.
  type Item = { providerId: string; providerName: string; model: ProviderModelInfo; disabledReason?: string }
  const seen = new Set<string>()
  const items: Item[] = []
  for (const [_providerId, group] of source) {
    const provider = favoriteOnly ? group.provider : (group.provider as FilteredProvider)
    if (!provider || (hasChatboxCatalog && provider.id === ModelProviderEnum.ChatboxAI)) continue
    const key = providerKey(provider.name)
    if (providerFilter && providerFilter !== key) continue
    const models = favoriteOnly
      ? group.models
          .map((favorite) => favorite.model)
          .filter((model): model is ProviderModelInfo => {
            if (!model) return false
            if (!modelMatchesSearch({ modelId: model.modelId, modelName: model.nickname }, search, provider.name)) {
              return false
            }
            return modelFilter ? modelFilter(model, provider.id) : !model.type || model.type === 'chat'
          })
      : (provider as FilteredProvider).models || []
    for (const model of models) {
      const dedupeKey = `${key}/${model.modelId}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      items.push({
        providerId: provider.id,
        providerName: provider.name,
        model,
        disabledReason: modelDisabledCheck?.(model, provider.id),
      })
    }
  }
  if (items.length === 0) return null

  // Unavailable models sink to the bottom (stable sort keeps the original order otherwise).
  items.sort((a, b) => Number(!!a.disabledReason) - Number(!!b.disabledReason))

  return (
    <>
      {items.map(({ providerId, providerName, model, disabledReason }) => {
        const detail: DetailModel = {
          providerId,
          providerName,
          modelId: model.modelId,
          name: model.nickname || model.modelId,
          capabilities: model.capabilities,
          disabledReason,
        }
        const detailKey = `${providerId}/${model.modelId}`
        return (
          <ModelRow
            key={detailKey}
            detail={detail}
            providerModel={model}
            providerLabel={showProviderLabel ? providerName : undefined}
            selected={selectedProviderId === providerId && selectedModelId === model.modelId}
            favorited={isFavorited(providerId, model.modelId)}
            mobile={isMobile}
            onSelect={() => onSelect(providerId, model.modelId)}
            onFavorite={() => onToggleFavorite(providerId, model.modelId)}
            onShowDetail={() => onShowMobileDetail(detail)}
            onDesktopDetailOpen={(anchor) => onDesktopDetailOpen(detailKey, detail, undefined, anchor)}
            onDesktopDetailClose={onDesktopDetailClose}
            onDisabledSelect={() => onDisabledSelect(detail.modelId)}
          />
        )
      })}
    </>
  )
}
