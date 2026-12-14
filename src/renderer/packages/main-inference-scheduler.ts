import { MAIN_SCHEDULER_CHANNEL, type MainSchedulerRequest } from '@shared/inference/desktop-scheduler'
import {
  type EnqueueSpec,
  PRIORITY_BASE,
  type ScheduledHandle,
  type SchedulerStatus,
} from '@shared/inference/local-scheduler'

type Invoke = (channel: string, request: MainSchedulerRequest) => Promise<SchedulerStatus | undefined>
type HandleOperation = Exclude<MainSchedulerRequest['operation'], 'enqueue' | 'suspendForDependent'>

export function enqueueMainInference(
  invoke: Invoke,
  spec: EnqueueSpec,
  reportError: (error: unknown) => void
): ScheduledHandle {
  const call = (request: MainSchedulerRequest) => invoke(MAIN_SCHEDULER_CHANNEL, request)

  function proxy(spec: EnqueueSpec, ready: Promise<SchedulerStatus | undefined>): ScheduledHandle {
    let status: SchedulerStatus = {
      id: '',
      state: 'queued',
      queuePosition: null,
      priority: spec.priority,
      effectivePriority: PRIORITY_BASE[spec.priority],
    }
    let revision = 0
    let reading = false
    ready.then(
      (initial) => {
        if (initial && revision === 0) status = initial
      },
      () => {
        status = { ...status, state: 'done', queuePosition: null }
      }
    )

    async function perform(operation: HandleOperation): Promise<void> {
      const requested = operation === 'status' || operation === 'whenRunning' ? revision : ++revision
      const initial = await ready
      if (!initial) throw new Error('Inference request is no longer active')
      const next = await call({ operation, id: initial.id })
      if (requested === revision) {
        // An admission result supersedes any earlier queue-position read.
        if (operation === 'whenRunning') ++revision
        status = next ?? { ...status, state: 'done', queuePosition: null }
      }
    }

    function update(operation: HandleOperation) {
      void perform(operation).catch(reportError)
    }

    return {
      get id() {
        return status.id
      },
      status() {
        if (status.state === 'queued' && !reading) {
          reading = true
          void perform('status')
            .catch(reportError)
            .finally(() => {
              reading = false
            })
        }
        return status
      },
      whenRunning: () => perform('whenRunning'),
      cancel: () => update('cancel'),
      markContinuation: () => update('markContinuation'),
      markTerminated: () => update('markTerminated'),
      resumeAfterDependent: () => update('resumeAfterDependent'),
      suspendForDependent(child) {
        ++revision
        status = { ...status, state: 'suspended', queuePosition: null }
        return proxy(
          child,
          ready.then((initial) => {
            if (!initial) throw new Error('Inference request is no longer active')
            return call({ operation: 'suspendForDependent', id: initial.id, spec: child })
          })
        )
      },
    }
  }

  return proxy(spec, call({ operation: 'enqueue', spec }))
}
