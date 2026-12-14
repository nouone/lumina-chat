import type { BrowserPartitionRequest } from './action-origin-policy'

export { createBrowserSitePolicy } from '@shared/blocked-sites'

export function installBrowserRequestBlock(
  webRequest: { onBeforeRequest: (listener: (details: BrowserPartitionRequest, reply: (response: { cancel: boolean }) => void) => void) => void },
  isBlocked: (request: BrowserPartitionRequest) => boolean
) {
  webRequest.onBeforeRequest((request, reply) => reply({ cancel: isBlocked(request) }))
}
