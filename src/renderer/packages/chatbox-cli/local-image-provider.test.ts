import { describe, expect, it } from 'vitest'
import { isLocalImageProvider, isLoopbackApiHost } from './local-image-provider'

describe('isLoopbackApiHost', () => {
  it.each([
    'http://127.0.0.1:8188/v1',
    'http://localhost:8188/v1',
    '127.0.0.1:8188',
    'http://[::1]:8188/v1',
    'http://sd.localhost/v1',
    'http://127.1.2.3:8188',
  ])('treats %s as local', (host) => {
    expect(isLoopbackApiHost(host)).toBe(true)
  })

  it.each([
    undefined,
    '',
    'https://api.openai.com/v1',
    'http://192.168.1.20:8188/v1',
    'http://localhost.example.com/v1',
    'http://127.0.0.1.example.com/v1',
    'not a url ::',
  ])('treats %s as remote', (host) => {
    expect(isLoopbackApiHost(host)).toBe(false)
  })
})

describe('isLocalImageProvider', () => {
  it('reads the provider apiHost from settings', () => {
    const settings = {
      providers: {
        'sd-server': { apiHost: 'http://127.0.0.1:8188/v1' },
        openai: { apiHost: 'https://api.openai.com/v1' },
      },
    }
    expect(isLocalImageProvider(settings, 'sd-server')).toBe(true)
    expect(isLocalImageProvider(settings, 'openai')).toBe(false)
    expect(isLocalImageProvider(settings, 'missing')).toBe(false)
  })
})
