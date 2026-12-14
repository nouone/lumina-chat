import type { EnqueueSpec } from './local-scheduler'

export const MAIN_SCHEDULER_ARGUMENT = '--lumina-main-inference-scheduler'
export const MAIN_SCHEDULER_CHANNEL = 'inference:schedule'

export type MainSchedulerRequest =
  | { operation: 'enqueue'; spec: EnqueueSpec }
  | { operation: 'suspendForDependent'; id: string; spec: EnqueueSpec }
  | {
      operation: 'status' | 'whenRunning' | 'cancel' | 'markContinuation' | 'markTerminated' | 'resumeAfterDependent'
      id: string
    }
