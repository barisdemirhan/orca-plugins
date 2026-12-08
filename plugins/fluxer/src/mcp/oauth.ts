// A minimal OAuth 2.1 authorization server for the loopback MCP endpoint: dynamic client
// registration, PKCE S256, and a one-time pairing code the person copies from the panel.
// Only SHA-256 digests of issued tokens are stored.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CODE_TTL_MS = 2 * 60 * 1000
const MAX_CLIENTS = 32
const MAX_TOKENS = 256

export type OAuthClient = { redirectUris: string[]; name: string; createdAt: number }
export type OAuthTokenRecord = { kind: 'access' | 'refresh'; clientId: string; expiresAt: number }
export type OAuthState = {
  clients: Record<string, OAuthClient>
  tokens: Record<string, OAuthTokenRecord>
}

export type OAuthStore = {
  load(): Promise<OAuthState>
  save(state: OAuthState): Promise<void>
}

export type Pairing = {
  /** True when `code` matches the current pairing code; a match uses it up. */
  redeem(code: string): boolean
}

export type HttpAnswer = {
  status: number
  json?: unknown
  html?: string
  headers?: Record<string, string>
}

type PendingCode = {
  clientId: string
  redirectUri: string
  challenge: string
  expiresAt: number
}

export function emptyOAuthState(): OAuthState {
  return { clients: {}, tokens: {} }
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function oauthError(status: number, error: string, description: string): HttpAnswer {
  return { status, json: { error, error_description: description } }
}

function isAllowedRedirect(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) {
    return false
  }
  try {
    const url = new URL(value)
    if (url.hash !== '' || url.username !== '' || url.password !== '') {
      return false
    }
    if (url.protocol === 'https:') {
      return true
    }
    if (url.protocol === 'http:') {
      return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    }
    // A private-use scheme (RFC 8252 §7.1), as native apps register.
    return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(url.protocol)
  } catch {
    return false
  }
}

export class OAuthServer {
  private readonly codes = new Map<string, PendingCode>()
  private failedPairings = 0

  constructor(
    private readonly options: {
      issuer: string
      resource: string
      store: OAuthStore
      pairing: Pairing
      now: () => number
    }
  ) {}

  protectedResourceMetadata(): unknown {
    return {
      resource: this.options.resource,
      authorization_servers: [this.options.issuer],
      bearer_methods_supported: ['header'],
      resource_name: 'Fluxer (Orca plugin)'
    }
  }

  authorizationServerMetadata(): unknown {
    const issuer = this.options.issuer
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none']
    }
  }

  async register(body: unknown): Promise<HttpAnswer> {
    const metadata = (typeof body === 'object' && body !== null ? body : {}) as Record<
      string,
      unknown
    >
    const uris = metadata.redirect_uris
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(isAllowedRedirect)) {
      return oauthError(400, 'invalid_redirect_uri', 'redirect_uris must be https, loopback http or a private-use scheme')
    }
    const state = await this.options.store.load()
    const clientId = `fluxer-${randomToken(12)}`
    const name = typeof metadata.client_name === 'string' ? metadata.client_name.slice(0, 80) : 'client'
    state.clients[clientId] = { redirectUris: uris as string[], name, createdAt: this.options.now() }
    const ids = Object.keys(state.clients)
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CLIENTS))) {
      delete state.clients[old]
    }
    await this.options.store.save(state)
    return {
      status: 201,
      json: {
        client_id: clientId,
        client_id_issued_at: Math.floor(this.options.now() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      }
    }
  }

  /** Checks an authorization request; the page or an error. */
  async authorizePage(query: URLSearchParams): Promise<HttpAnswer> {
    const checked = await this.checkAuthorizeRequest(query)
    if ('error' in checked) {
      return checked.error
    }
    return { status: 200, html: this.page(query, null) }
  }

  async authorizeSubmit(form: URLSearchParams): Promise<HttpAnswer> {
    const checked = await this.checkAuthorizeRequest(form)
    if ('error' in checked) {
      return checked.error
    }
    const redirect = new URL(checked.redirectUri)
    const state = form.get('state')
    if (form.get('decision') === 'deny') {
      redirect.searchParams.set('error', 'access_denied')
      if (state) redirect.searchParams.set('state', state)
      return { status: 302, headers: { location: redirect.toString() } }
    }
    const pairingCode = (form.get('pairing_code') ?? '').trim().toUpperCase()
    if (this.failedPairings >= 5 || !this.options.pairing.redeem(pairingCode)) {
      this.failedPairings += 1
      const message =
        this.failedPairings >= 5
          ? 'Too many wrong codes. Create a new pairing code in the Fluxer panel and restart sign-in.'
          : 'That code does not match. Copy the current pairing code from the Fluxer panel in Orca.'
      return { status: 400, html: this.page(form, message) }
    }
    this.failedPairings = 0
    return { status: 302, headers: { location: this.grant(checked, state) } }
  }

  /**
   * Approves an authorization request without the sign-in page, for a host with no browser: the
   * caller already proved itself (the setup code), so no pairing code is asked. Takes the
   * authorization address the browser was sent to and answers the address it would have landed on.
   */
  async approve(authorizationUrl: string): Promise<{ redirect: string } | { error: string }> {
    let query: URLSearchParams
    try {
      const url = new URL(authorizationUrl.trim())
      if (url.pathname !== '/oauth/authorize') {
        return { error: 'That is not a Fluxer sign-in address (it should end in /oauth/authorize?...).' }
      }
      query = url.searchParams
    } catch {
      return { error: 'Paste the whole sign-in address, starting with http://127.0.0.1.' }
    }
    const checked = await this.checkAuthorizeRequest(query)
    if ('error' in checked) {
      return { error: checked.message }
    }
    return { redirect: this.grant(checked, query.get('state')) }
  }

  /** Issues a one-time authorization code and builds the return address carrying it. */
  private grant(checked: { clientId: string; redirectUri: string; challenge: string }, state: string | null): string {
    const code = randomToken()
    this.codes.set(digest(code), {
      clientId: checked.clientId,
      redirectUri: checked.redirectUri,
      challenge: checked.challenge,
      expiresAt: this.options.now() + CODE_TTL_MS
    })
    const redirect = new URL(checked.redirectUri)
    redirect.searchParams.set('code', code)
    if (state) redirect.searchParams.set('state', state)
    redirect.searchParams.set('iss', this.options.issuer)
    return redirect.toString()
  }

  /** A new pairing code was made: wrong-code lockout starts over. */
  resetPairingAttempts(): void {
    this.failedPairings = 0
  }

  async token(form: URLSearchParams): Promise<HttpAnswer> {
    const grant = form.get('grant_type')
    if (grant === 'authorization_code') {
      return this.exchangeCode(form)
    }
    if (grant === 'refresh_token') {
      return this.refresh(form)
    }
    return oauthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token')
  }

  async verifyBearer(header: string | undefined): Promise<boolean> {
    const match = /^Bearer\s+([A-Za-z0-9_-]{20,})$/.exec(header ?? '')
    if (!match) {
      return false
    }
    const state = await this.options.store.load()
    const record = state.tokens[digest(match[1]!)]
    return record?.kind === 'access' && record.expiresAt > this.options.now() && record.clientId in state.clients
  }

  /** Revokes every client and token, so each agent must sign in again. */
  async revokeAll(): Promise<void> {
    this.codes.clear()
    await this.options.store.save(emptyOAuthState())
  }

  private async checkAuthorizeRequest(
    params: URLSearchParams
  ): Promise<
    { clientId: string; redirectUri: string; challenge: string } | { error: HttpAnswer; message: string }
  > {
    const refuse = (message: string) => ({ error: { status: 400, html: this.errorPage(message) }, message })
    const clientId = params.get('client_id') ?? ''
    const redirectUri = params.get('redirect_uri') ?? ''
    const state = await this.options.store.load()
    const client = state.clients[clientId]
    if (!client || !client.redirectUris.includes(redirectUri)) {
      return refuse('Unknown client or redirect address.')
    }
    const challenge = params.get('code_challenge') ?? ''
    if (
      params.get('response_type') !== 'code' ||
      params.get('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)
    ) {
      return refuse('PKCE S256 and response_type=code are required.')
    }
    const resource = params.get('resource')
    if (resource && resource !== this.options.resource) {
      return refuse('Unknown resource.')
    }
    return { clientId, redirectUri, challenge }
  }

  private async exchangeCode(form: URLSearchParams): Promise<HttpAnswer> {
    const code = form.get('code') ?? ''
    const key = digest(code)
    const pending = this.codes.get(key)
    this.codes.delete(key)
    if (!pending || pending.expiresAt < this.options.now()) {
      return oauthError(400, 'invalid_grant', 'Unknown or expired code')
    }
    const verifier = form.get('code_verifier') ?? ''
    if (
      pending.clientId !== form.get('client_id') ||
      pending.redirectUri !== form.get('redirect_uri') ||
      !safeEqual(digest(verifier), pending.challenge)
    ) {
      return oauthError(400, 'invalid_grant', 'Code verifier, client or redirect does not match')
    }
    return this.issue(pending.clientId)
  }

  private async refresh(form: URLSearchParams): Promise<HttpAnswer> {
    const state = await this.options.store.load()
    const key = digest(form.get('refresh_token') ?? '')
    const record = state.tokens[key]
    if (
      !record ||
      record.kind !== 'refresh' ||
      record.expiresAt < this.options.now() ||
      record.clientId !== form.get('client_id') ||
      !(record.clientId in state.clients)
    ) {
      return oauthError(400, 'invalid_grant', 'Unknown or expired refresh token')
    }
    delete state.tokens[key]
    await this.options.store.save(state)
    return this.issue(record.clientId)
  }

  private async issue(clientId: string): Promise<HttpAnswer> {
    const state = await this.options.store.load()
    const now = this.options.now()
    for (const [key, record] of Object.entries(state.tokens)) {
      if (record.expiresAt < now) {
        delete state.tokens[key]
      }
    }
    const access = randomToken()
    const refresh = randomToken()
    state.tokens[digest(access)] = { kind: 'access', clientId, expiresAt: now + ACCESS_TOKEN_TTL_MS }
    state.tokens[digest(refresh)] = { kind: 'refresh', clientId, expiresAt: now + REFRESH_TOKEN_TTL_MS }
    const keys = Object.keys(state.tokens)
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_TOKENS))) {
      delete state.tokens[old]
    }
    await this.options.store.save(state)
    return {
      status: 200,
      headers: { 'cache-control': 'no-store' },
      json: {
        access_token: access,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refresh
      }
    }
  }

  private page(params: URLSearchParams, error: string | null): string {
    const keep = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']
    const hidden = keep
      .map((name) => [name, params.get(name)] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== null)
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
      .join('')
    const alert = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect an agent to Fluxer</title>
<style>body{font:15px system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}@media(prefers-color-scheme:dark){body{color:#eee;background:#161616}input{background:#222;color:#eee}}input[type=text]{font:20px ui-monospace,monospace;letter-spacing:.2em;width:100%;box-sizing:border-box;padding:.5rem;text-transform:uppercase}.error{color:#c0392b}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style></head>
<body><h1>Connect an agent to Fluxer</h1><p>Orca is asking for access to the Fluxer plugin's tools, which read and post messages as your bot. Enter the pairing code shown in Orca's Fluxer panel.</p>${alert}
<form method="post" action="/oauth/authorize">${hidden}<label for="code">Pairing code</label><p><input id="code" type="text" name="pairing_code" autocomplete="off" autofocus maxlength="16" required></p>
<button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny" formnovalidate>Deny</button></form></body></html>`
  }

  private errorPage(message: string): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fluxer sign-in</title></head><body><h1>Fluxer sign-in failed</h1><p>${escapeHtml(message)}</p></body></html>`
  }
}
