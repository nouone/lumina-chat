/**
 * Executor-Judge Phase 1 package entry.
 *
 * Exposes the deterministic orchestration runtime, the read-only Judge
 * toolset and the read-only command classifier. No UI, no session-store
 * wiring: callers inject models, tools and system prompts (see orchestrator).
 */
export {
  EJ_MAX_CYCLES_DEFAULT,
  EJ_MAX_CYCLES_HARD_CAP,
  normalizeMaxCycles,
  parseJudgeVerdict,
  drainChatStream,
  isSubscriptionLimitError,
  runExecutorJudge,
} from './orchestrator'
export type {
  JudgeToolActivity,
  EjCycleRecord,
  EjJudgeRequest,
  EjPorts,
  EjRunOptions,
  EjRunRecord,
  EjStatus,
  EjStopReason,
  EjUsage,
  EjVerdict,
} from './orchestrator'
export {
  buildJudgeToolset,
  buildJudgeBridgeTools,
  buildUnavailableJudgeTool,
  JUDGE_PTC_TOOL_NAME,
  wrapReadOnlyTool,
} from './judge-tools'
export type { JudgeRunCommandPolicyDecision, JudgeToolset, JudgeToolsetOptions } from './judge-tools'
export { classifyRunCommandReadOnly } from './command-policy'
export type { CommandClassification } from './command-policy'
export {
  JudgeSessionController,
  getJudgeSessionController,
  resolveJudgeSelection,
  resolveSessionMaxCycles,
  _resetJudgeControllersForTests,
} from './judge-session'
export type { JudgePartUpdate, JudgeReviewRequest, JudgeRuntimeDeps } from './judge-session'