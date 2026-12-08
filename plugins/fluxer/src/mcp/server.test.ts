import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { afterEach, assert, beforeEach, describe, test } from 'orca/testing'
import { emptyOAuthState, OAuthServer, type OAuthState } from './oauth'
import { McpHttpServer, type McpTool } from './server'

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: unknown }

const REDIRECT = 'http://127.0.0.1:9999/callback'
const PAIRING = 'ABCD2345'

let server: McpHttpServer
let port = 0
let now = 1_700_000_000_000
let pairingCode: string | null = PAIRING

const echo: McpTool = {
  name: 'echo',
  title: 'Echo',
  description: 'Echoes its text',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  async call(args) {
    return { text: `echo: ${String(args.text)}` }
  }
}

/** Loopback-only HTTP through node:http, so tests can set Host and Origin themselves. */
function call(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...options.headers } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json })
        })
      }
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

const form = (values: Record<string, string>): { headers: Record<string, string>; body: string } => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(values).toString()
})

const pkce = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url')

async function register(): Promise<string> {
  const reply = await call('POST', '/oauth/register', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'test agent' })
  })
  assert.equal(reply.status, 201)
  return (reply.json as { client_id: string }).client_id
}

function authorizeParams(clientId: string, verifier: string): Record<string, string> {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: pkce(verifier),
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `http://127.0.0.1:${port}/mcp`
  }
}

async function authorize(clientId: string, verifier: string, code = PAIRING): Promise<Reply> {
  return call('POST', '/oauth/authorize', form({ ...authorizeParams(clientId, verifier), pairing_code: code, decision: 'allow' }))
}

async function signIn(): Promise<{ clientId: string; access: string; refresh: string }> {
  const clientId = await register()
  const verifier = 'v'.repeat(20) + 'erifier-for-tests-0123456789'
  const location = new URL(String((await authorize(clientId, verifier)).headers.location))
  const reply = await call(
    'POST',
    '/oauth/token',
    form({
      grant_type: 'authorization_code',
      code: location.searchParams.get('code')!,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT
    })
  )
  assert.equal(reply.status, 200)
  const tokens = reply.json as { access_token: string; refresh_token: string }
  return { clientId, access: tokens.access_token, refresh: tokens.refresh_token }
}

function rpc(access: string, body: unknown): Promise<Reply> {
  return call('POST', '/mcp', {
    headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

beforeEach(async () => {
  now = 1_700_000_000_000
  pairingCode = PAIRING
  let stored: OAuthState = emptyOAuthState()
  server = new McpHttpServer({
    port: 0,
    tools: () => [echo],
    serverInfo: { name: 'fluxer', version: '0.0.0-test' },
    log: () => {},
    createOAuth: (issuer, resource) =>
      new OAuthServer({
        issuer,
        resource,
        now: () => now,
        pairing: { redeem: (code) => pairingCode !== null && code === pairingCode },
        store: {
          load: async () => structuredClone(stored),
          save: async (state) => {
            stored = structuredClone(state)
          }
        }
      })
  })
  await server.start()
  port = server.port
})

afterEach(async () => {
  await server.stop()
})

describe('MCP OAuth', () => {
  test('serves protected-resource and authorization-server metadata', async () => {
    const issuer = `http://127.0.0.1:${port}`
    const resource = await call('GET', '/.well-known/oauth-protected-resource/mcp')
    assert.deepEqual(resource.json, {
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      resource_name: 'Fluxer (Orca plugin)'
    })
    const metadata = (await call('GET', '/.well-known/oauth-authorization-server')).json as Record<string, unknown>
    assert.equal(metadata.issuer, issuer)
    assert.equal(metadata.authorization_endpoint, `${issuer}/oauth/authorize`)
    assert.equal(metadata.token_endpoint, `${issuer}/oauth/token`)
    assert.equal(metadata.registration_endpoint, `${issuer}/oauth/register`)
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256'])
  })

  test('registration refuses non-loopback http redirect URIs', async () => {
    const reply = await call('POST', '/oauth/register', {
      body: JSON.stringify({ redirect_uris: ['http://evil.example.test/cb'] })
    })
    assert.equal(reply.status, 400)
    assert.equal((reply.json as { error: string }).error, 'invalid_redirect_uri')
  })

  test('authorization code + PKCE S256 with the pairing code yields tokens that open /mcp', async () => {
    const clientId = await register()
    const verifier = 'test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz'
    const page = await call('GET', `/oauth/authorize?${new URLSearchParams(authorizeParams(clientId, verifier))}`)
    assert.equal(page.status, 200)
    assert.match(page.text, /Pairing code/)

    const redirect = await authorize(clientId, verifier, ' abcd2345 ')
    assert.equal(redirect.status, 302)
    const location = new URL(String(redirect.headers.location))
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT)
    assert.equal(location.searchParams.get('state'), 'xyz')
    assert.equal(location.searchParams.get('iss'), `http://127.0.0.1:${port}`)

    const exchange = (code: string, codeVerifier: string) =>
      call(
        'POST',
        '/oauth/token',
        form({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: REDIRECT })
      )
    const tokens = await exchange(location.searchParams.get('code')!, verifier)
    assert.equal(tokens.status, 200)
    const body = tokens.json as { access_token: string; token_type: string; expires_in: number; refresh_token: string }
    assert.equal(body.token_type, 'Bearer')
    assert.equal(body.expires_in, 3600)
    assert.equal((await rpc(body.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200)

    // The code is single-use.
    assert.equal((await exchange(location.searchParams.get('code')!, verifier)).status, 400)
  })

  test('a wrong PKCE verifier is refused', async () => {
    const clientId = await register()
    const verifier = 'right-verifier-0123456789-abcdefghijklmnopqrstuvwxyz'
    const location = new URL(String((await authorize(clientId, verifier)).headers.location))
    const reply = await call(
      'POST',
      '/oauth/token',
      form({
        grant_type: 'authorization_code',
        code: location.searchParams.get('code')!,
        code_verifier: 'wrong-verifier-0123456789-abcdefghijklmnopqrstuvwxyz',
        client_id: clientId,
        redirect_uri: REDIRECT
      })
    )
    assert.equal(reply.status, 400)
    assert.equal((reply.json as { error: string }).error, 'invalid_grant')
  })

  test('refresh rotates: the old refresh token stops working, the new pair works', async () => {
    const { clientId, refresh } = await signIn()
    const refreshWith = (token: string) =>
      call('POST', '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId }))
    const rotated = await refreshWith(refresh)
    assert.equal(rotated.status, 200)
    const next = rotated.json as { access_token: string; refresh_token: string }
    assert.notEqual(next.refresh_token, refresh)
    assert.equal((await refreshWith(refresh)).status, 400)
    assert.equal((await rpc(next.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200)
    assert.equal((await refreshWith(next.refresh_token)).status, 200)
  })

  test('five wrong pairing codes lock sign-in until a new pairing code resets it', async () => {
    const clientId = await register()
    const verifier = 'lockout-verifier-0123456789-abcdefghijklmnopqrstuvwxyz'
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await authorize(clientId, verifier, 'WRONG999')).status, 400)
    }
    const locked = await authorize(clientId, verifier)
    assert.equal(locked.status, 400)
    assert.match(locked.text, /Too many wrong codes/)
    server.oauth!.resetPairingAttempts()
    assert.equal((await authorize(clientId, verifier)).status, 302)
  })

  test('access tokens expire after an hour', async () => {
    const { access } = await signIn()
    now += 60 * 60 * 1000 + 1
    assert.equal((await rpc(access, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401)
  })
})

describe('MCP HTTP guard', () => {
  test('a non-loopback Host or a foreign Origin is refused with 403', async () => {
    const metadata = '/.well-known/oauth-authorization-server'
    assert.equal((await call('GET', metadata, { headers: { host: `evil.example.test:${port}` } })).status, 403)
    assert.equal((await call('GET', metadata, { headers: { origin: 'https://evil.example.test' } })).status, 403)
    assert.equal((await call('GET', metadata, { headers: { host: `localhost:${port}` } })).status, 200)
    assert.equal((await call('GET', metadata, { headers: { origin: `http://localhost:${port}` } })).status, 200)
  })

  test('/mcp without a bearer token is 401 and points at the resource metadata', async () => {
    const reply = await call('POST', '/mcp', { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })
    assert.equal(reply.status, 401)
    assert.equal(
      reply.headers['www-authenticate'],
      `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`
    )
  })

  test('initialize, tools/list, tools/call and notifications over JSON-RPC', async () => {
    const { access } = await signIn()
    const init = await rpc(access, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const initResult = (init.json as { result: Record<string, unknown> }).result
    assert.equal(initResult.protocolVersion, '2025-06-18')
    assert.deepEqual(initResult.serverInfo, { name: 'fluxer', version: '0.0.0-test' })
    const fallback = await rpc(access, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
    assert.equal((fallback.json as { result: { protocolVersion: string } }).result.protocolVersion, '2025-11-25')

    assert.equal((await rpc(access, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)

    const list = await rpc(access, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    assert.deepEqual(list.json, {
      jsonrpc: '2.0',
      id: 3,
      result: { tools: [{ name: 'echo', title: 'Echo', description: 'Echoes its text', inputSchema: echo.inputSchema }] }
    })

    const called = await rpc(access, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } })
    assert.deepEqual(called.json, {
      jsonrpc: '2.0',
      id: 4,
      result: { content: [{ type: 'text', text: 'echo: hi' }], isError: false }
    })

    const unknown = await rpc(access, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } })
    assert.equal((unknown.json as { error: { code: number } }).error.code, -32602)
  })
})
