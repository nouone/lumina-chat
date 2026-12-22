import { describe, expect, it, vi } from 'vitest'
import { createBrowserActionOriginPolicy } from './action-origin-policy'
import { createBrowserSitePolicy, installBrowserRequestBlock } from './site-policy'

it('blocks unapproved destinations for the scoped tab across request types and after the action', () => {
  const policy = createBrowserActionOriginPolicy(createBrowserSitePolicy())
  const report = vi.fn()
  const action = policy.startAction({
    webContentsId: 11,
    runId: 'run',
    currentUrl: 'https://page.example/path',
    userOrigins: ['https://user.example', 'https://paypal.com', 'wss://user.example'],
    actionOrigins: ['https://one-action.example', 'wss://socket.example'],
    report,
  })
  const onBeforeRequest = vi.fn()
  installBrowserRequestBlock({ onBeforeRequest }, policy.deny)
  const request = onBeforeRequest.mock.calls[0][0]
  function check(url: string, cancel: boolean, webContentsId?: number, resourceType?: string, method = 'GET') {
    const reply = vi.fn()
    request({ url, webContentsId, resourceType, method }, reply)
    expect(reply).toHaveBeenCalledWith({ cancel })
  }
  check('https://page.example/x', false, 11, 'xhr', 'POST')
  check('https://user.example/redirect', false, 11, 'mainFrame')
  check('https://unapproved.example/redirect', true, 11, 'mainFrame')
  check('https://unapproved.example/sub', true, 11, 'subFrame')
  check('https://unapproved.example/ping?secret=x', true, 11, 'ping', 'POST')
  check('wss://unapproved.example/ws', true, 11, 'webSocket')
  check('wss://socket.example/ws', true, 11, 'webSocket')
  check('wss://user.example/ws', false, 11, 'webSocket')
  check('wss://user.example/ws', true, 22, 'webSocket')
  check('https://paypal.com/', true, 11, 'mainFrame')
  check('https://page.example/service-worker', true)
  check('https://page.example/not-identified', true, -1)
  check('https://unapproved.example/other-tab', false, 22, 'xhr')
  check('https://one-action.example/now', false, 11, 'xhr')
  action.endAction()
  check('https://one-action.example/timer', true, 11, 'xhr')
  check('https://unapproved.example/timer', true, 11, 'xhr')
  expect(report).toHaveBeenCalledWith({
    origin: 'https://unapproved.example', method: 'POST', reason: 'outside-approved-origins', runId: 'run', webContentsId: 11,
  })
  policy.tabDestroyed(11)
  check('https://unapproved.example/new-document', false, 11, 'xhr')
  check('https://page.example/service-worker', false)
})

it('denies partition requests without a tab even before the first action when configured strictly', () => {
  expect(createBrowserActionOriginPolicy(() => false, true).deny({ url: 'https://worker.example/' })).toBe(true)
})

it('never lets a later action on the tab turn a local approval into a run-wide origin', () => {
  const policy = createBrowserActionOriginPolicy(() => false)
  const action = policy.startAction({
    webContentsId: 11, runId: 'run', currentUrl: 'https://page.example',
    userOrigins: [], actionOrigins: ['https://one-action.example'], report: vi.fn(),
  })
  action.endAction()
  expect(() => policy.startAction({
    webContentsId: 11, runId: 'run', currentUrl: 'https://one-action.example',
    userOrigins: [], actionOrigins: [], report: vi.fn(),
  })).toThrow('not approved for this run')
})

describe('any-origin scope', () => {
  it('lets an approved run reach other sites but still blocks blocked sites', () => {
    const policy = createBrowserActionOriginPolicy((url) => url.includes('blocked.example'), true)
    policy.startAction({
      webContentsId: 7,
      runId: 'r1',
      currentUrl: 'https://www.asus.com/support/',
      userOrigins: [],
      actionOrigins: [],
      anyOrigin: true,
      report: () => undefined,
    })
    expect(policy.deny({ url: 'https://nomos.asus.com/api/v1/Token/Get', webContentsId: 7, method: 'POST' })).toBe(false)
    expect(policy.deny({ url: 'https://www.google.com/recaptcha/enterprise.js', webContentsId: 7 })).toBe(false)
    expect(policy.deny({ url: 'https://blocked.example/x', webContentsId: 7 })).toBe(true)
  })
})
