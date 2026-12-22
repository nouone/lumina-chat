import { useProviders } from '@/hooks/useProviders'
import ProviderImageIcon from '../icons/ProviderImageIcon'

/** Provider icon for the selector: custom providers without their own icon get a outlined letter-in-square monogram. */
export function SelectorProviderIcon({
  providerId,
  providerName,
  size,
}: {
  providerId: string
  providerName?: string
  size: number
}) {
  const { providers } = useProviders()
  const info = providers.find((provider) => provider.id === providerId)
  if (info?.isCustom && !info.iconUrl) {
    const letter = (providerName || info.name || '?').trim().charAt(0).toUpperCase()
    return (
      <span
        aria-hidden
        className="flex flex-shrink-0 items-center justify-center rounded-[4px] border border-solid border-chatbox-tint-tertiary font-medium text-chatbox-tint-secondary"
        style={{ width: size, height: size, fontSize: Math.round(size * 0.55), lineHeight: 1, paddingTop: 1 }}
      >
        {letter}
      </span>
    )
  }
  return <ProviderImageIcon provider={providerId} providerName={providerName} size={size} />
}
