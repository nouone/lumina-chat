import { createECDH, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createWebPush, encryptPushPayload, parseSubscription, vapidAuthorization } from './web-push'

const b = (s: string) => Buffer.from(s, 'base64url')

describe('web push', () => {
  it('matches the RFC 8291 appendix A test vector', () => {
    const body = encryptPushPayload(
      b('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
      b('BTBZMqHH6r4Tts7J_aSIgg'),
      Buffer.from('When I grow up, I want to be a watermelon'),
      { salt: b('DGv6ra1nlYgDCS1FRnbzlw'), serverPrivate: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') }
    )
    expect(body.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
    )
  })

  it('signs a VAPID token for the push service origin', () => {
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const pub = ecdh.getPublicKey()
    const keys = { publicKey: pub.toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') }
    const header = vapidAuthorization('https://web.push.apple.com/QGuQ', keys, 'mailto:a@b.c', 1000)
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!
    expect(k).toBe(keys.publicKey)
    const [head, claims, signature] = jwt.split('.')
    expect(JSON.parse(b(claims).toString())).toEqual({ aud: 'https://web.push.apple.com', exp: 1000 + 43200, sub: 'mailto:a@b.c' })
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
      format: 'jwk',
    })
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, b(signature))).toBe(true)
  })

  it('accepts only https endpoints with well-formed browser keys', () => {
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') }
    expect(parseSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys })).toBeTruthy()
    expect(parseSubscription({ endpoint: 'http://fcm.googleapis.com/x', keys })).toBeUndefined()
    expect(parseSubscription({ endpoint: 'https://x', keys: { ...keys, auth: 'AA' } })).toBeUndefined()
  })

  it('sends to every subscription, skips a watched chat and forgets gone endpoints', async () => {
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') }
    const fetch = vi.fn(async (url: string) => new Response(null, { status: url.includes('gone') ? 410 : 201 }))
    const file = join(mkdtempSync(join(tmpdir(), 'push-')), 'web-push.json')
    let watched = ''
    const push = createWebPush({ file, fetch: fetch as unknown as typeof globalThis.fetch, watching: (id) => id === watched })
    push.subscribe({ endpoint: 'https://push.example/ok', keys })
    push.subscribe({ endpoint: 'https://push.example/gone', keys })

    watched = 's1'
    await push.send({ sessionId: 's1', title: 'T', body: 'B' })
    expect(fetch).not.toHaveBeenCalled()

    watched = ''
    await push.send({ sessionId: 's1', title: 'T', body: 'B', tag: 's1' })
    expect(fetch).toHaveBeenCalledTimes(2)
    const init = fetch.mock.calls[0][1] as unknown as RequestInit & { headers: Record<string, string> }
    expect(init.headers['Content-Encoding']).toBe('aes128gcm')
    expect(init.headers.Authorization).toMatch(/^vapid t=/)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.subscriptions.map((s: { endpoint: string }) => s.endpoint)).toEqual(['https://push.example/ok'])
  })
})
