import {
  BASIC_CHAT_RUNS,
  type BasicChatImagePaintCommand,
  type BasicChatImagePaintProgressEvent,
  type BasicChatImagePaintResult,
  type BasicChatSelection,
} from '@shared/basic-chat-runs'
import type { ModelInterface } from '@shared/models/types'
import { mainHostAuxiliaryEnabled } from './host-auxiliary-generation'

/** The image-service seam only consumes paint; the rest of ModelInterface stays in the host. */
export type HostAwareImageModel = Pick<ModelInterface, 'paint'>

/**
 * A paint-capable model whose provider job lives in the main process. Only
 * portable request data and result strings cross the boundary; the image
 * service keeps ownership of reference resolution, output persistence,
 * progress projection and task resumption.
 */
export class MainHostImageModel implements HostAwareImageModel {
  constructor(private readonly selection: BasicChatSelection) {}

  async paint(
    params: { prompt: string; images?: { imageUrl: string }[]; num: number; aspectRatio?: string },
    signal?: AbortSignal,
    callback?: (picBase64: string) => void | Promise<void>
  ): Promise<string[]> {
    const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined
    if (!desktop?.invoke) throw new Error('Main-host image generation is unavailable')
    const operationId = crypto.randomUUID()
    const onProgress = (event: BasicChatImagePaintProgressEvent | undefined) => {
      if (event?.operationId === operationId) void callback?.(event.image)
    }
    const unsubscribe = desktop.onImagePaintProgress?.(onProgress)
    const abort = () => {
      // Cancellation is best-effort: the operation's own failure path reports
      // the terminal state if the cancel request itself fails.
      void desktop.invoke(BASIC_CHAT_RUNS.cancel, operationId).catch(() => {})
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const command: BasicChatImagePaintCommand = {
        operationId,
        selection: this.selection,
        prompt: params.prompt,
        ...(params.images?.length ? { referenceImages: params.images.map((image) => image.imageUrl) } : {}),
        num: params.num,
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
      }
      const result = (await desktop.invoke(BASIC_CHAT_RUNS.imagePaint, command)) as BasicChatImagePaintResult
      return result.images
    } finally {
      unsubscribe?.()
      signal?.removeEventListener('abort', abort)
    }
  }
}

/**
 * Host-aware image model construction: the named main operation when the
 * desktop main scheduler is active, otherwise the current renderer path.
 */
export async function createHostAwareImageModel(
  selection: BasicChatSelection,
  createRendererModel: () => Promise<HostAwareImageModel>
): Promise<HostAwareImageModel> {
  if (!mainHostAuxiliaryEnabled()) return createRendererModel()
  return new MainHostImageModel(selection)
}
