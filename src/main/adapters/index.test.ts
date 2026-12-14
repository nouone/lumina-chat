import { ApiError, NetworkError } from '@shared/models/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mainFetch, desktopSessionFetch, subscriptionFetch } = vi.hoisted(() => ({
  mainFetch: vi.fn(),
  desktopSessionFetch: vi.fn(),
  subscriptionFetch: vi.fn(),
}))

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0-test' } }))
vi.mock('../store-node', () => ({
  desktopSettings: {
    protectsCredentials: true,
    readForOperation: () => ({ settings: {} }),
    refreshOAuth: vi.fn(),
    signOutOAuth: vi.fn(),
  },
  getConfig: () => ({}),
}))
vi.mock('../main-fetch', () => ({ mainFetch, desktopSessionFetch }))
vi.mock('../chatgpt-subscription-electron', () => ({
  isSubscriptionUrl: (url: string) => url.startsWith('https://subscription.test/'),
  subscriptionFetch,
}))
vi.mock('../oauth/registry', () => ({ getOAuthProvider: vi.fn() }))

import { createModelDependencies } from './index'

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

describe('main model dependency transport parity', () => {
  beforeEach(() => {
    mainFetch.mockReset()
    desktopSessionFetch.mockReset()
    subscriptionFetch.mockReset()
    vi.unstubAllGlobals()
  })

  it('routes subscription URLs through the main-owned subscription transport', async () => {
    const dependencies = await createModelDependencies(true)
    subscriptionFetch.mockResolvedValue(new Response('subscription ok'))
    const response = await dependencies.request.apiRequest!({
      url: 'https://subscription.test/v1/chat',
      method: 'POST',
      body: '{"hello":true}',
    })
    expect(await response.text()).toBe('subscription ok')
    expect(subscriptionFetch).toHaveBeenCalledWith('https://subscription.test/v1/chat', {
      method: 'POST',
      body: '{"hello":true}',
      signal: undefined,
    })
    expect(mainFetch).not.toHaveBeenCalled()
    expect(desktopSessionFetch).not.toHaveBeenCalled()
  })

  it('dispatches proxied requests to the desktop session stack and direct requests to the default stack', async () => {
    const dependencies = await createModelDependencies(true)
    mainFetch.mockResolvedValue(new Response('direct ok'))
    desktopSessionFetch.mockResolvedValue(new Response('proxy ok'))
    await dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat', useProxy: true })
    await dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat' })
    expect(desktopSessionFetch).toHaveBeenCalledOnce()
    expect(mainFetch).toHaveBeenCalledOnce()
    const proxiedInit = desktopSessionFetch.mock.calls[0][1]
    expect(proxiedInit?.method).toBe('GET')
    expect(new Headers(proxiedInit?.headers).get('Content-Type')).toBe('application/json')
    const directInit = mainFetch.mock.calls[0][1]
    expect(new Headers(directInit?.headers).get('Content-Type')).toBe('application/json')
  })

  it('keeps caller headers and sets a JSON content type only when absent', async () => {
    const dependencies = await createModelDependencies(true)
    mainFetch.mockResolvedValue(new Response('ok'))
    await dependencies.request.apiRequest!({
      url: 'https://api.test/v1/chat',
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'text/plain' },
      body: 'plain body',
    })
    const headers = new Headers(mainFetch.mock.calls[0][1]?.headers)
    expect(headers.get('Authorization')).toBe('Bearer test-key')
    expect(headers.get('Content-Type')).toBe('text/plain')
    expect(mainFetch.mock.calls[0][1]?.body).toBe('plain body')
  })

  it('retries transient network failures and then reports a typed network error', async () => {
    const dependencies = await createModelDependencies(true)
    mainFetch.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce(new Response('recovered'))
    const response = await dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat', retry: 2 })
    expect(await response.text()).toBe('recovered')
    expect(mainFetch).toHaveBeenCalledTimes(2)

    mainFetch.mockRejectedValue(new Error('still down'))
    const failure = await dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat', retry: 1 }).catch(
      (caught: unknown) => caught
    )
    expect(failure).toBeInstanceOf(NetworkError)
    expect(failure).toMatchObject({ message: 'Network Error: still down', host: 'https://api.test' })
    expect(mainFetch).toHaveBeenCalledTimes(4)
  })

  it('does not retry upstream responses and carries status plus retry-after into ApiError', async () => {
    const dependencies = await createModelDependencies(true)
    mainFetch.mockResolvedValue(new Response('upstream said no', { status: 503, headers: { 'retry-after': '30' } }))
    const error = await dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat' }).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: 'API Error: Status Code 503',
      responseBody: 'upstream said no',
      statusCode: 503,
      retryAfter: '30',
    })
    expect(mainFetch).toHaveBeenCalledOnce()
  })

  it('propagates caller cancellation without retrying', async () => {
    const dependencies = await createModelDependencies(true)
    mainFetch.mockRejectedValue(abortError())
    await expect(dependencies.request.apiRequest!({ url: 'https://api.test/v1/chat' })).rejects.toThrow(
      'The operation was aborted'
    )
    expect(mainFetch).toHaveBeenCalledOnce()
  })

  it('rejects blocked vendor URLs before dispatch', async () => {
    const dependencies = await createModelDependencies(true)
    await expect(dependencies.request.apiRequest!({ url: 'https://chatboxai.app/api' })).rejects.toThrow(
      'Vendor services and telemetry are disabled'
    )
    expect(mainFetch).not.toHaveBeenCalled()
    expect(desktopSessionFetch).not.toHaveBeenCalled()
  })

  it('delegates fetchWithOptions to the shared afetch with retry options', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('afetched'))
    vi.stubGlobal('fetch', fetchImpl)
    const dependencies = await createModelDependencies(true)
    const response = await dependencies.request.fetchWithOptions!(
      'https://api.test/v1/chat',
      { method: 'POST', body: '{}' },
      { retry: 2, parseChatboxRemoteError: true }
    )
    expect(await response.text()).toBe('afetched')
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0][1]?.method).toBe('POST')
  })

  it('exposes a non-throwing remote config stub matching the renderer shape', async () => {
    const dependencies = await createModelDependencies(true)
    expect(dependencies.getRemoteConfig()).toEqual({ setting_chatboxai_first: false })
  })
})
