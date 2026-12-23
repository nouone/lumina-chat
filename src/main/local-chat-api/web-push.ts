/**
 * Phone notifications over Web Push (RFC 8030/8291/8292) with node:crypto only.
 * The page subscribes from an HTTPS origin (Tailscale serve); the desktop keeps
 * the VAPID key pair and the subscriptions in one private JSON file and sends
 * encrypted notices straight to the browser's push service.
 */
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface PushSubscriptionRecord {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface PushNotice {
  sessionId: string
  title: string
  body: string
  /** Same tag replaces the earlier notice for that chat on the phone. */
  tag?: string
}

const b64url = (data: Buffer) => data.toString('base64url')
const fromB64url = (text: string) => Buffer.from(text, 'base64url')
const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest()

/** RFC 8291 aes128gcm body for one record. `salt` and `serverPrivate` are fixed only in tests. */
export function encryptPushPayload(
  uaPublic: Buffer,
  authSecret: Buffer,
  plaintext: Buffer,
  fixed: { salt?: Buffer; serverPrivate?: Buffer } = {}
): Buffer {
  const ecdh = createECDH('prime256v1')
  if (fixed.serverPrivate) ecdh.setPrivateKey(fixed.serverPrivate)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPublic)
  const prkKey = hmac(authSecret, shared)
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]))
  const salt = fixed.salt ?? randomBytes(16)
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12)
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(4096, 16)
  header.writeUInt8(asPublic.length, 20)
  return Buffer.concat([header, asPublic, encrypted])
}

/** RFC 8292 `Authorization: vapid t=<jwt>, k=<public key>` for one endpoint. */
export function vapidAuthorization(
  endpoint: string,
  keys: { publicKey: string; privateKey: string },
  subject: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const pub = fromB64url(keys.publicKey)
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
      d: keys.privateKey,
    },
    format: 'jwk',
  })
  const part = (value: unknown) => b64url(Buffer.from(JSON.stringify(value)))
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: subject })}`
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${unsigned}.${b64url(signature)}, k=${keys.publicKey}`
}

/** A subscription the page sent: an https push endpoint and the two browser keys. */
export function parseSubscription(value: unknown): PushSubscriptionRecord | undefined {
  const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null
  if (!v || typeof v.endpoint !== 'string' || v.endpoint.length > 2048) return undefined
  try {
    if (new URL(v.endpoint).protocol !== 'https:') return undefined
  } catch {
    return undefined
  }
  const p256dh = v.keys?.p256dh
  const auth = v.keys?.auth
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return undefined
  if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) return undefined
  return { endpoint: v.endpoint, keys: { p256dh, auth } }
}

interface PushState {
  publicKey: string
  privateKey: string
  subscriptions: PushSubscriptionRecord[]
}

const MAX_SUBSCRIPTIONS = 10

export function createWebPush(options: {
  file: string
  /** True while an open page is showing that chat; the phone then stays quiet. */
  watching?: (sessionId: string) => boolean
  fetch?: typeof fetch
  log?: (message: string) => void
}) {
  let state: PushState | undefined
  const load = (): PushState => {
    if (state) return state
    try {
      if (existsSync(options.file)) {
        const saved = JSON.parse(readFileSync(options.file, 'utf8')) as PushState
        if (typeof saved.publicKey === 'string' && typeof saved.privateKey === 'string' && Array.isArray(saved.subscriptions)) {
          state = saved
          return state
        }
      }
    } catch {
      // A damaged file starts over: the phone subscribes again.
    }
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    state = { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(ecdh.getPrivateKey()), subscriptions: [] }
    save()
    return state
  }
  const save = () => {
    if (!state) return
    mkdirSync(dirname(options.file), { recursive: true })
    writeFileSync(options.file, JSON.stringify(state), { mode: 0o600 })
  }
  const doFetch = options.fetch ?? fetch
  let watching = options.watching ?? (() => false)

  return {
    publicKey: () => load().publicKey,
    setWatching(probe: (sessionId: string) => boolean) {
      watching = probe
    },
    subscribe(subscription: PushSubscriptionRecord) {
      const s = load()
      s.subscriptions = [...s.subscriptions.filter((x) => x.endpoint !== subscription.endpoint), subscription].slice(-MAX_SUBSCRIPTIONS)
      save()
    },
    unsubscribe(endpoint: string) {
      const s = load()
      s.subscriptions = s.subscriptions.filter((x) => x.endpoint !== endpoint)
      save()
    },
    hasSubscriptions: () => load().subscriptions.length > 0,
    async send(notice: PushNotice): Promise<void> {
      const s = load()
      if (!s.subscriptions.length || watching(notice.sessionId)) return
      const payload = Buffer.from(JSON.stringify(notice))
      const gone: string[] = []
      await Promise.all(
        s.subscriptions.map(async (sub) => {
          try {
            const body = encryptPushPayload(fromB64url(sub.keys.p256dh), fromB64url(sub.keys.auth), payload)
            const res = await doFetch(sub.endpoint, {
              method: 'POST',
              headers: {
                Authorization: vapidAuthorization(sub.endpoint, s, 'mailto:notifications@lumina-chat.app'),
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
                TTL: '3600',
                Urgency: 'high',
                ...(notice.tag ? { Topic: notice.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
              },
              body,
            })
            if (res.status === 404 || res.status === 410) gone.push(sub.endpoint)
            else if (!res.ok) options.log?.(`[push] ${new URL(sub.endpoint).host} answered ${res.status}`)
          } catch (error) {
            options.log?.(`[push] send failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        })
      )
      if (gone.length) {
        s.subscriptions = s.subscriptions.filter((x) => !gone.includes(x.endpoint))
        save()
      }
    },
  }
}

export type WebPush = ReturnType<typeof createWebPush>
