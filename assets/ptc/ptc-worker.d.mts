/**
 * Types for the build-free PTC worker (assets/ptc/ptc-worker.mjs).
 * The worker ships verbatim via extraResources; this declaration lets the
 * TypeScript side (tests, tooling) import its VM core with real types.
 */

export interface PtcWorkerLimits {
  maxBridgeCalls: number
  maxBridgeResultChars: number
  maxResultChars: number
  maxConsoleChars: number
}

export declare const PTC_LIMITS: PtcWorkerLimits

export type PtcWorkerMessage = Record<string, unknown>

export declare function startPtcProgram(options: {
  code: string
  config?: Partial<PtcWorkerLimits>
  send: (message: PtcWorkerMessage) => void
}): {
  /** Settles with nothing; the final outcome arrives on `send` as {type:'outcome', outcome}. */
  done: Promise<void>
  handleMessage: (message: PtcWorkerMessage) => void
}