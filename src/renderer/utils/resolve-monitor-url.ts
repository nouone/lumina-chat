export function resolveMonitorUrl(value?: string, apiHost?: string) {
  const path = value?.trim()
  if (!path) return undefined
  try {
    const url = /^https?:\/\//i.test(path)
      ? new URL(path)
      : new URL(path, new URL('/', apiHost))
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {
    // The address may be incomplete while editing.
  }
  return undefined
}
