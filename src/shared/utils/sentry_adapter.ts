/**
 * Cross-platform Sentry adapter interface
 * Allows a unified error-reporting API across environments
 */
export interface SentryAdapter {
  captureException(error: unknown): void
  withScope(callback: (scope: SentryScope) => void): void
}

export interface SentryScope {
  setTag(key: string, value: string): void
  setExtra(key: string, value: unknown): void
}
