import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const scope = 'chatgpt.tokens.use.direct'
const callbackPath = '/auth/callback'
const terminalRefreshErrors = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])
const random = () => randomBytes(32).toString('base64url')

interface Encryption {
  isAvailable(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

interface Registration {
  subject: string
  email?: string
  clientId: string
  idToken?: string
}

interface Credentials extends Registration {
  idToken: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  refreshAt: number
  scopes: string[]
  pendingRefresh?: { credential: Credentials; receivedAt: number }
}

interface Configuration {
  authorization_endpoint: string
  token_endpoint: string
  revocation_endpoint: string
  jwks_uri: string
}

async function officialFetch(url: string, init: RequestInit = {}) {
  const timeout = AbortSignal.timeout(30_000)
  return fetch(url, {
    ...init,
    redirect: 'error',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  })
}

async function discovery(): Promise<Configuration> {
  const response = await officialFetch(`${issuer}/.well-known/openid-configuration`)
  if (!response.ok) throw new Error('ChatGPT sign-in configuration is unavailable.')
  const config = await response.json()
  const endpoints = ['authorization_endpoint', 'token_endpoint', 'revocation_endpoint', 'jwks_uri']
  if (
    config.issuer !== issuer ||
    endpoints.some((key) => typeof config[key] !== 'string' || new URL(config[key]).origin !== issuer)
  ) {
    throw new Error('ChatGPT sign-in configuration could not be verified.')
  }
  return config
}

async function verifiedIdentity(
  config: Configuration,
  token: string,
  clientId: string,
  nonce?: string,
  receivedAt = Date.now()
) {
  const [header, payload, signature, extra] = token.split('.')
  if (!header || !payload || !signature || extra !== undefined) throw new Error('Invalid ChatGPT identity token.')
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString())
  if (alg !== 'RS256' || typeof kid !== 'string') throw new Error('Unsupported ChatGPT identity signature.')
  const response = await officialFetch(config.jwks_uri)
  if (!response.ok) throw new Error('ChatGPT identity keys are unavailable.')
  const { keys } = await response.json()
  const key = keys.find(
    (entry: { kid: string; kty: string; use?: string }) =>
      entry.kid === kid && entry.kty === 'RSA' && (!entry.use || entry.use === 'sig')
  )
  if (
    !key ||
    !verify(
      'RSA-SHA256',
      new Uint8Array(Buffer.from(`${header}.${payload}`)),
      createPublicKey({ key, format: 'jwk' }),
      new Uint8Array(Buffer.from(signature, 'base64url'))
    )
  ) {
    throw new Error('ChatGPT identity signature could not be verified.')
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
  const now = receivedAt / 1000
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (
    claims.iss !== issuer ||
    !audiences.includes(clientId) ||
    (audiences.length > 1 && claims.azp !== clientId) ||
    (claims.azp !== undefined && claims.azp !== clientId) ||
    typeof claims.sub !== 'string' ||
    !claims.sub ||
    typeof claims.exp !== 'number' ||
    claims.exp <= now ||
    typeof claims.iat !== 'number' ||
    claims.iat > now + 5 ||
    (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + 5)) ||
    (nonce !== undefined && claims.nonce !== nonce)
  ) {
    throw new Error('ChatGPT identity claims could not be verified.')
  }
  return { subject: claims.sub as string, email: typeof claims.email === 'string' ? claims.email : undefined }
}

async function exchange(config: Configuration, fields: Record<string, string>) {
  const response = await officialFetch(config.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({ ...fields, resource }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    if (fields.grant_type === 'refresh_token' && terminalRefreshErrors.has(data.error))
      throw new ReconnectRequired('ChatGPT authorization expired. Sign in again.')
    throw new Error(`ChatGPT token request failed (HTTP ${response.status}).`)
  }
  return response.json()
}

class ReconnectRequired extends Error {}

function grant(data: any, previous?: Credentials) {
  const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/) : (previous?.scopes ?? [])
  if (!scopes.includes(scope))
    throw new ReconnectRequired('ChatGPT plan usage was not granted. Enable plan usage when signing in.')
  if (
    typeof data.access_token !== 'string' ||
    !data.access_token ||
    data.token_type?.toLowerCase() !== 'bearer' ||
    typeof data.refresh_token !== 'string' ||
    !data.refresh_token ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  ) {
    throw new Error('OpenAI returned incomplete ChatGPT plan credentials.')
  }
  const expiresAt = Date.now() + data.expires_in * 1000
  const earliest =
    typeof data.earliest_refresh_at === 'string'
      ? Date.parse(data.earliest_refresh_at)
      : Number(data.earliest_refresh_at) * 1000
  return {
    accessToken: data.access_token as string,
    refreshToken: data.refresh_token as string,
    scopes,
    expiresAt,
    refreshAt: Math.max(expiresAt - 60_000, Number.isFinite(earliest) ? earliest : 0),
  }
}

async function authorize(
  config: Configuration,
  hostId: string,
  openBrowser: (url: string) => Promise<void>,
  prior?: Registration
) {
  const nonce = random()
  const state = random()
  const verifier = random()
  const signal = AbortSignal.timeout(240_000)
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The sign-in callback could not start.')
  const redirect = `http://127.0.0.1:${address.port}${callbackPath}`
  let clearListener = () => {}
  const callback = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
    const abort = () => reject(new Error('ChatGPT sign-in timed out.'))
    signal.addEventListener('abort', abort, { once: true })
    clearListener = () => signal.removeEventListener('abort', abort)
    server.on('request', (request, response) => {
      const url = new URL(request.url || '/', redirect)
      if (request.method !== 'GET' || url.pathname !== callbackPath || url.searchParams.get('state') !== state) {
        response.writeHead(400).end('Invalid sign-in callback.')
        return
      }
      const code = url.searchParams.get('code')
      const clientId = url.searchParams.get('client_id') ?? prior?.clientId
      if (
        url.searchParams.has('error') ||
        !code ||
        !clientId?.startsWith('oaiapp_') ||
        (prior && clientId !== prior.clientId)
      ) {
        response.writeHead(400).end('ChatGPT sign-in was declined or could not continue.')
        reject(new Error('OpenAI did not authorize this ChatGPT connection.'))
        return
      }
      response
        .writeHead(200, { 'cache-control': 'no-store' })
        .end('Received your response. Return to Lumina to finish signing in.')
      resolve({ code, clientId })
    })
  })
  try {
    const destination = new URL(config.authorization_endpoint)
    destination.search = new URLSearchParams({
      response_type: 'code',
      client_id: prior?.clientId ?? 'dynamic_agent_client',
      redirect_uri: redirect,
      scope: `openid profile email offline_access resource.invoke ${scope}`,
      resource,
      nonce,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(prior ? {} : { agent_name_hint: 'Lumina' }),
      ext_agent_host_id: hostId,
      ...(prior?.idToken ? { id_token_hint: prior.idToken } : prior?.email ? { login_hint: prior.email } : {}),
    }).toString()
    const [{ code, clientId }] = await Promise.all([
      callback,
      openBrowser(destination.href).catch(() => {
        throw new Error('Could not open the browser for ChatGPT sign-in.')
      }),
    ])
    const data = await exchange(config, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    })
    if (typeof data.id_token !== 'string') throw new Error('OpenAI did not return a verifiable ChatGPT identity.')
    const identity = await verifiedIdentity(config, data.id_token, clientId, nonce)
    if (prior && identity.subject !== prior.subject)
      throw new Error('The authenticated account did not match the connected ChatGPT account.')
    return { ...identity, ...grant(data), clientId, idToken: data.id_token as string }
  } finally {
    clearListener()
    server.close()
    server.closeAllConnections()
  }
}

function waitForToken<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class ChatGPTSubscription {
  private queue: Promise<unknown> = Promise.resolve()
  private connection = new AbortController()

  constructor(
    private directory: string,
    private encryption: Encryption,
    private openBrowser: (url: string) => Promise<void>
  ) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.catch(() => undefined)
    return result
  }

  private async atomic(file: string, contents: Buffer | string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temporary = join(this.directory, `${file}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, typeof contents === 'string' ? contents : new Uint8Array(contents), {
        mode: 0o600,
        flag: 'wx',
      })
      await rename(temporary, join(this.directory, file))
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private async credentials(): Promise<Credentials | undefined> {
    try {
      const encrypted = await readFile(join(this.directory, 'credentials'))
      if (!this.encryption.isAvailable()) throw new Error('Secure credential storage is unavailable.')
      return JSON.parse(this.encryption.decrypt(encrypted))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async registration(): Promise<Registration | undefined> {
    try {
      const encrypted = await readFile(join(this.directory, 'registration'))
      return JSON.parse(this.encryption.decrypt(encrypted))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private saveCredentials(account: Credentials) {
    return this.atomic('credentials', this.encryption.encrypt(JSON.stringify(account)))
  }

  async status() {
    const account = await this.credentials()
    return { connected: Boolean(account), email: account?.email }
  }

  signIn() {
    return this.serialize(async () => {
      if (!this.encryption.isAvailable()) throw new Error('Secure credential storage is unavailable.')
      const hostFile = join(this.directory, 'host')
      let hostId: string
      try {
        hostId = await readFile(hostFile, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hostId = `urn:uuid:${randomUUID()}`
        await this.atomic('host', hostId)
      }
      const previous = (await this.credentials()) ?? (await this.registration())
      const account = await authorize(await discovery(), hostId, this.openBrowser, previous)
      const { clientId, subject, email } = account
      await this.atomic('registration', this.encryption.encrypt(JSON.stringify({ clientId, subject, email })))
      await this.saveCredentials(account)
      return { connected: true, email: account.email }
    })
  }

  signOut() {
    this.connection.abort()
    return this.serialize(async () => {
      try {
        const account = await this.credentials()
        if (!account) return
        const config = await discovery()
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await officialFetch(config.revocation_endpoint, {
            method: 'POST',
            body: new URLSearchParams({
              token: account.pendingRefresh?.credential.refreshToken ?? account.refreshToken,
              token_type_hint: 'refresh_token',
              client_id: account.clientId,
            }),
          }).catch(() => undefined)
          if (response?.ok) return
          if (attempt === 0 && (!response || response.status >= 500)) await delay(500)
          else break
        }
        throw new Error('Revocation failed')
      } catch {
        throw new Error('Signed out locally. To confirm revocation, disconnect Lumina in ChatGPT Settings.')
      } finally {
        await rm(join(this.directory, 'credentials'), { force: true })
        this.connection = new AbortController()
      }
    })
  }

  private token(signal: AbortSignal) {
    return this.serialize(async () => {
      signal.throwIfAborted()
      const account = await this.credentials()
      if (!account) throw new Error('Sign in to ChatGPT Subscription in Lumina settings.')
      if (!account.pendingRefresh && Date.now() < account.refreshAt) {
        if (Date.now() < account.expiresAt) return account.accessToken
        throw new Error('ChatGPT authorization has expired and OpenAI has not opened the refresh window yet.')
      }
      try {
        const config = await discovery()
        if (!account.pendingRefresh) {
          signal.throwIfAborted()
          const data = await exchange(config, {
            grant_type: 'refresh_token',
            client_id: account.clientId,
            refresh_token: account.refreshToken,
          })
          const receivedAt = Date.now()
          const updated = { ...account, ...grant(data, account), idToken: data.id_token }
          if (typeof updated.idToken !== 'string') {
            throw new ReconnectRequired('ChatGPT did not return a verifiable identity on refresh. Sign in again.')
          }
          // Persist the rotated token before fetching keys. Resume verification after a restart
          // without presenting a refresh token that OpenAI has already invalidated.
          account.pendingRefresh = { credential: updated, receivedAt }
          await this.saveCredentials(account)
        }
        const { credential, receivedAt } = account.pendingRefresh
        const identity = await verifiedIdentity(config, credential.idToken, account.clientId, undefined, receivedAt)
        if (identity.subject !== account.subject) {
          throw new ReconnectRequired('ChatGPT account changed. Sign in again.')
        }
        await this.saveCredentials(credential)
        return credential.accessToken
      } catch (error) {
        if (error instanceof ReconnectRequired) await rm(join(this.directory, 'credentials'), { force: true })
        throw error
      }
    })
  }

  async request(operation: 'models' | 'responses', body?: string, signal?: AbortSignal) {
    const connection = this.connection.signal
    const requestSignal = AbortSignal.any([connection, AbortSignal.timeout(180_000), ...(signal ? [signal] : [])])
    requestSignal.throwIfAborted()
    const token = await waitForToken(this.token(requestSignal), requestSignal)
    requestSignal.throwIfAborted()
    return fetch(`${resource}/${operation}`, {
      redirect: 'error',
      signal: requestSignal,
      method: operation === 'models' ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(operation === 'models'
          ? { accept: 'application/json' }
          : {
              'content-type': 'application/json',
              accept: 'text/event-stream',
            }),
      },
      body,
    })
  }
}
