import { createStore, useStore } from 'zustand'
import type { GenerateImageParams } from '@chatbox/core/application/image-generation'
import { startQueuedImageGeneration } from '@/packages/chatbox-cli/image-queue'
import { getLogger } from '@/lib/utils'
import { getImageGenerationService, startImageGeneration } from './imageGenerationActions'
import { imageGenerationStore } from './imageGenerationStore'

const log = getLogger('image-generation-queue')

export interface QueuedImageJob {
  id: string
  prompt: string
  params: GenerateImageParams
}

interface ImageGenerationQueueState {
  jobs: QueuedImageJob[]
}

interface ImageGenerationQueueActions {
  enqueue: (params: GenerateImageParams) => string
  remove: (id: string) => void
  clear: () => void
}

/**
 * Submissions made while the image service is busy. The image service runs one
 * generation at a time, so queued jobs wait here and the driver below starts
 * each one as soon as the service goes idle. Jobs survive route changes; the
 * queue lives as long as the app.
 */
export const imageGenerationQueueStore = createStore<
  ImageGenerationQueueState & ImageGenerationQueueActions
>((set, get) => ({
  jobs: [],

  enqueue: (params) => {
    const id = `queued-image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    set({ jobs: [...get().jobs, { id, prompt: params.prompt, params }] })
    ensureDriver()
    pump()
    return id
  },

  remove: (id) => set({ jobs: get().jobs.filter((job) => job.id !== id) }),
  clear: () => set({ jobs: [] }),
}))

let driverSubscribed = false
let starting = false

/** Subscribe to the image service once, so idle transitions drain the queue. */
function ensureDriver(): void {
  if (driverSubscribed) return
  driverSubscribed = true
  getImageGenerationService().subscribe(() => pump())
}

/** Start the head job whenever the service is free; jobs wait otherwise. */
function pump(): void {
  if (starting) return
  if (imageGenerationStore.getState().currentGeneratingId !== null) return
  const job = imageGenerationQueueStore.getState().jobs[0]
  if (!job) return
  starting = true
  startQueuedImageGeneration(() => startImageGeneration(job.params))
    .then(() => {
      imageGenerationQueueStore.getState().remove(job.id)
    })
    .catch((error: unknown) => {
      // A failed start already leaves an errored record for the user to see;
      // drop the job so the queue keeps moving.
      log.error('Queued image generation failed:', error)
      imageGenerationQueueStore.getState().remove(job.id)
    })
    .finally(() => {
      starting = false
      pump()
    })
}

export function useImageQueueJobs(): QueuedImageJob[] {
  return useStore(imageGenerationQueueStore, (s) => s.jobs)
}