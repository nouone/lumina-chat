import { useEffect, useState } from 'react'
import type { ImageGenerationProgressUpdate } from '@chatbox/core/application/image-generation'

/**
 * Lightweight progress fan-out for UI consumers. The application service owns
 * the monitoring; this module only re-publishes events so components can
 * subscribe without importing the full actions graph.
 */

export interface ImageGenerationProgressEvent {
  recordId: string
  sessionId?: string
  update: ImageGenerationProgressUpdate
}

type Listener = (event: ImageGenerationProgressEvent) => void

const listeners = new Set<Listener>()

export function subscribeImageGenerationProgress(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function publishImageGenerationProgress(event: ImageGenerationProgressEvent): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // A failing view must not break generation monitoring.
    }
  }
}

/** Latest progress for one record; undefined until telemetry arrives. */
export function useImageGenerationProgress(recordId: string | null | undefined): ImageGenerationProgressUpdate | undefined {
  const [update, setUpdate] = useState<ImageGenerationProgressUpdate | undefined>(undefined)
  useEffect(() => {
    setUpdate(undefined)
    if (!recordId) return undefined
    return subscribeImageGenerationProgress((event) => {
      if (event.recordId === recordId) setUpdate(event.update)
    })
  }, [recordId])
  return update
}