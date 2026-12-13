import '@shared/providers' // Side-effect: populates the provider definition registry.
import { describe, expect, it } from 'vitest'
import { resolveMonitorUrl, resolveProviderPageUrl, resolveProviderSegmentUrl } from './resolve-monitor-url'

describe('resolveMonitorUrl', () => {
  it('resolves a relative monitor path against the API host', () => {
    expect(resolveMonitorUrl('/#monitor', 'http://localhost:8080')).toBe('http://localhost:8080/#monitor')
    expect(resolveMonitorUrl('/monitor', 'https://engine.example/v1')).toBe('https://engine.example/monitor')
  })

  it('accepts a full monitor URL as configured', () => {
    expect(resolveMonitorUrl('http://localhost:8080/#live', 'https://ignored.example')).toBe(
      'http://localhost:8080/#live'
    )
  })

  it('falls back to the API host root when no monitor path is set', () => {
    expect(resolveMonitorUrl('', 'http://localhost:8081')).toBe('http://localhost:8081/')
    expect(resolveMonitorUrl(undefined, 'https://engine.example/v1')).toBe('https://engine.example/')
  })

  it('adds a scheme to bare hosts', () => {
    expect(resolveMonitorUrl('', 'localhost:8081')).toBe('http://localhost:8081/')
    expect(resolveMonitorUrl('', 'engine.example')).toBe('https://engine.example/')
  })

  it('returns undefined when neither address nor host is usable', () => {
    expect(resolveMonitorUrl('', '')).toBeUndefined()
    expect(resolveMonitorUrl(undefined, '   ')).toBeUndefined()
    expect(resolveMonitorUrl('', undefined)).toBeUndefined()
  })

  it('survives an address incomplete while editing', () => {
    expect(resolveMonitorUrl('http://', 'http://localhost:8080')).toBeUndefined()
  })
})

describe('resolveProviderPageUrl', () => {
  it('uses the saved page when entered', () => {
    expect(resolveProviderPageUrl('openai', { monitorUrl: '/#live', apiHost: 'http://localhost:8080' })).toBe(
      'http://localhost:8080/#live'
    )
  })

  it('uses the saved API host when no page is entered', () => {
    expect(resolveProviderPageUrl('openai', { monitorUrl: '', apiHost: 'http://localhost:8080' })).toBe(
      'http://localhost:8080/'
    )
  })

  it('falls back to the provider definition default host when nothing is entered', () => {
    expect(resolveProviderPageUrl('openai', undefined)).toBe('https://api.openai.com/')
    expect(resolveProviderPageUrl('openai', { monitorUrl: '', apiHost: '' })).toBe('https://api.openai.com/')
  })

  it('returns undefined when the provider is unknown and nothing is entered', () => {
    expect(resolveProviderPageUrl('not-a-provider', undefined)).toBeUndefined()
    expect(resolveProviderPageUrl(undefined, undefined)).toBeUndefined()
  })
})

describe('resolveProviderSegmentUrl', () => {
  it('resolves a segment path against the API host', () => {
    expect(resolveProviderSegmentUrl({ apiHost: 'http://localhost:8080' }, { path: '/health' })).toBe(
      'http://localhost:8080/health'
    )
  })

  it('resolves a segment against a full configured page URL', () => {
    expect(
      resolveProviderSegmentUrl(
        { monitorUrl: 'http://engine.example/ui', apiHost: 'http://api.example' },
        { path: '/logs' }
      )
    ).toBe('http://engine.example/ui/logs')
  })

  it('keeps hash routes intact', () => {
    expect(resolveProviderSegmentUrl({ apiHost: 'http://localhost:8080' }, { path: '/#health' })).toBe(
      'http://localhost:8080/#health'
    )
  })

  it('returns undefined without a path', () => {
    expect(resolveProviderSegmentUrl({ apiHost: 'http://localhost:8080' }, { path: '' })).toBeUndefined()
    expect(resolveProviderSegmentUrl(undefined, { path: '/health' })).toBeUndefined()
  })
})