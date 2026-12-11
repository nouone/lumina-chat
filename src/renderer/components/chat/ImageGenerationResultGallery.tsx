import { memo, useMemo } from 'react'
import { imageGenerationSourcesToPictures } from './image-generation-result'
import { PictureGallery } from './PictureGallery'

export const ImageGenerationResultGallery = memo(function ImageGenerationResultGallery({
  images,
  compact = false,
  onImageClick,
}: {
  images: readonly string[]
  compact?: boolean
  /** Called with the clicked image's index in `images` instead of opening the built-in viewer. */
  onImageClick?: (index: number) => void
}) {
  const pictures = useMemo(() => imageGenerationSourcesToPictures(images), [images])
  return pictures.length > 0 ? (
    <PictureGallery
      pictures={pictures}
      compact={compact}
      onPictureClick={onImageClick ? (picture) => onImageClick(pictures.indexOf(picture)) : undefined}
    />
  ) : null
})
