import platform from '../platform'

/**
 * Main-process quit path. Judge sessions are renderer-owned: their in-flight
 * model requests and parked approval gates are cancelled here when main pushes
 * `app:shutdown` from its before-quit hook, before the window is torn down.
 *
 * The judge module is deliberately pre-warmed through a dynamic import instead
 * of a static one: it is only needed once a review has run, so its bundle cost
 * must not join every startup. The shutdown handler itself stays synchronous
 * so it still fires when quit races the window teardown.
 */
let cancelAllJudgeSessions: (() => number) | null = null
void import('../packages/executor-judge/judge-session')
  .then((mod) => {
    cancelAllJudgeSessions = mod.cancelAllJudgeSessions
  })
  .catch(() => {
    // Without the module no review can run, so there is nothing to cancel.
  })

platform.onAppShutdown?.(() => {
  cancelAllJudgeSessions?.()
})