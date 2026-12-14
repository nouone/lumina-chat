import { MAIN_SCHEDULER_CHANNEL } from '@shared/inference/desktop-scheduler'
import {
  type EnqueueSpec,
  InferenceScheduler,
  PRIORITY_BASE,
  type ScheduledHandle,
} from '@shared/inference/local-scheduler'
import { resolveProviderConcurrency } from '@shared/inference/provider-concurrency'
import { ipcMain, type WebContents } from 'electron'
import { z } from 'zod'
import { desktopSettings } from './store-node'

const specSchema = z.object({
  providerId: z.string().min(1),
  priority: z.custom<EnqueueSpec['priority']>(
    (value) => typeof value === 'string' && Object.hasOwn(PRIORITY_BASE, value)
  ),
  sessionKey: z.string().optional(),
  cacheKey: z.string().optional(),
  model: z.string().optional(),
})

const requestSchema = z.union([
  z.object({ operation: z.literal('enqueue'), spec: specSchema }),
  z.object({ operation: z.literal('suspendForDependent'), id: z.string(), spec: specSchema }),
  z.object({
    operation: z.enum([
      'status',
      'whenRunning',
      'cancel',
      'markContinuation',
      'markTerminated',
      'resumeAfterDependent',
    ]),
    id: z.string(),
  }),
])

export const mainInferenceSchedulingEnabled = process.env.LUMINA_MAIN_BASIC_CHAT === '1'
export const inferenceScheduler = new InferenceScheduler()

export function registerInferenceSchedulingHandlers(getOwner: () => WebContents | undefined): void {
  if (!mainInferenceSchedulingEnabled) return
  const rendererHandles = new WeakMap<WebContents, Map<string, ScheduledHandle>>()

  function getHandles(sender: WebContents) {
    const existing = rendererHandles.get(sender)
    if (existing) return existing
    const handles = new Map<string, ScheduledHandle>()
    rendererHandles.set(sender, handles)
    const releaseHandles = () => {
      for (const handle of handles.values()) handle.cancel()
      handles.clear()
      inferenceScheduler.tick()
    }
    sender.once('destroyed', releaseHandles)
    sender.on('render-process-gone', releaseHandles)
    sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) releaseHandles()
    })
    return handles
  }

  function registerProvider(providerId: string) {
    const { settings } = desktopSettings.read()
    inferenceScheduler.registerProvider(providerId, {
      name: settings.customProviders?.find((provider) => provider.id === providerId)?.name,
      concurrency: resolveProviderConcurrency(providerId, settings),
    })
  }

  ipcMain.handle(MAIN_SCHEDULER_CHANNEL, async (event, raw: unknown) => {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      throw new Error('Inference scheduling is only available to the main application window.')
    }
    const request = requestSchema.parse(raw)
    const handles = getHandles(owner)
    if (request.operation === 'enqueue') {
      registerProvider(request.spec.providerId)
      const handle = inferenceScheduler.enqueue(request.spec)
      handles.set(handle.id, handle)
      return handle.status()
    }
    const handle = handles.get(request.id)
    if (!handle) {
      if (request.operation === 'whenRunning' || request.operation === 'suspendForDependent') {
        throw new Error('Inference request is no longer active')
      }
      return undefined
    }
    if (request.operation === 'suspendForDependent') {
      registerProvider(request.spec.providerId)
      const child = handle.suspendForDependent(request.spec)
      handles.set(child.id, child)
      return child.status()
    }
    if (request.operation === 'whenRunning') {
      await handle.whenRunning()
    } else if (request.operation !== 'status') {
      handle[request.operation]()
      if (request.operation === 'cancel') inferenceScheduler.tick()
    }
    const status = handle.status()
    if (status.state === 'done') handles.delete(handle.id)
    return status
  })
}
