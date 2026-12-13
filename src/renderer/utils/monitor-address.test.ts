import { describe, expect, it } from 'vitest'
import { isMonitorAddress } from './monitor-address'

describe('isMonitorAddress', () => {
  it('matches an exact address', () => {
    expect(isMonitorAddress('http://localhost:8080/#monitor', 'http://localhost:8080/#monitor')).toBe(true)
  })

  it('matches after a trailing-slash or index-page redirect', () => {
    expect(isMonitorAddress('http://localhost:8080/', 'http://localhost:8080')).toBe(true)
    expect(isMonitorAddress('http://localhost:8080/index.html', 'http://localhost:8080')).toBe(true)
  })

  it('matches a path below the monitor path', () => {
    expect(isMonitorAddress('http://localhost:8080/monitor/live', 'http://localhost:8080/monitor')).toBe(true)
  })

  it('matches a hash-routed monitor page and its sub-routes', () => {
    expect(isMonitorAddress('http://localhost:8080/#monitor', 'http://localhost:8080/#monitor')).toBe(true)
    expect(isMonitorAddress('http://localhost:8080/#monitor/session/1', 'http://localhost:8080/#monitor')).toBe(true)
  })

  it('tolerates a hash-route redirect that rewrites the address', () => {
    // The configured address is a bare host; the engine redirects to a hash route.
    expect(isMonitorAddress('http://localhost:8080/#/monitor', 'http://localhost:8080')).toBe(true)
  })

  it('does not match a different origin', () => {
    expect(isMonitorAddress('http://example.com/#monitor', 'http://localhost:8080/#monitor')).toBe(false)
  })

  it('does not match an unrelated path on the same origin', () => {
    expect(isMonitorAddress('http://localhost:8080/chat', 'http://localhost:8080/#monitor')).toBe(false)
  })

  it('does not match an empty page or monitor address', () => {
    expect(isMonitorAddress('', 'http://localhost:8080/#monitor')).toBe(false)
    expect(isMonitorAddress('http://localhost:8080/#monitor', '')).toBe(false)
  })
})