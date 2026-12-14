import { describe, expect, it, vi } from 'vitest'
import { createBrowserSitePolicy, installBrowserRequestBlock } from './site-policy'

describe('built-in browser request policy', () => {
  it('blocks main frames, subframes and script requests to blocked destinations', () => {
    const onBeforeRequest = vi.fn()
    const isBlocked = createBrowserSitePolicy('broker.example')
    installBrowserRequestBlock({ onBeforeRequest }, (request) => isBlocked(request.url))
    const decide = onBeforeRequest.mock.calls[0][0]
    for (const [resourceType, url] of [
      ['mainFrame', 'https://CHASE.com./'],
      ['subFrame', 'https://accounts.paypal.com/login'],
      ['xhr', 'https://api.broker.example/submit'],
      ['webSocket', 'wss://api.paypal.com/socket'],
    ]) {
      const reply = vi.fn()
      decide({ resourceType, url }, reply)
      expect(reply).toHaveBeenCalledWith({ cancel: true })
    }
    const reply = vi.fn()
    decide({ resourceType: 'xhr', url: 'https://paypal.com.example.org/' }, reply)
    expect(reply).toHaveBeenCalledWith({ cancel: false })
  })
})
