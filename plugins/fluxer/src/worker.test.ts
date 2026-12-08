import { createHmac } from 'node:crypto'
import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { SocketLike, Timers } from './fluxer/gateway'
import type { FetchLike } from './fluxer/instance'
import * as worker from './worker'
import { configureRuntime } from './worker'

const NOW = 1_700_000_000_000
const SERVER = 'https://chat.example.test'
const WEBHOOK = 'https://hooks.example.test/w/abc'
// Base64 of 24 fixed bytes: a fake signing secret.
const SECRET_BYTES = Buffer.from('fake-signing-secret-1234')
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`

class FakeSocket implements SocketLike {
  sent: { op: number; d?: unknown }[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { op: number; d?: unknown })
  }
  close(): void {
    this.closed = true
  }
  server(payload: { op: number; d?: unknown; s?: number; t?: string }): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
}

type Request = { url: string; method: string; headers: Record<string, string>; body: string | undefined }

/** Fake network: only *.example.test answers, so nothing can reach a real server. */
function fakeNetwork() {
  const requests: Request[] = []
  const sockets: FakeSocket[] = []
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    if (!url.hostname.endsWith('.example.test')) {
      throw new Error(`blocked request to ${url.hostname}`)
    }
    const method = init?.method ?? 'GET'
    requests.push({
      url: input,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined
    })
    if (input === `${SERVER}/.well-known/fluxer`) {
      return Response.json({ endpoints: { api: `${SERVER}/api`, gateway: 'wss://gateway.example.test' } })
    }
    if (input === `${SERVER}/api/v1/users/@me`) {
      return Response.json({ id: '100', username: 'orcabot', bot: true })
    }
    if (url.pathname.includes('/reactions/')) {
      return new Response(null, { status: 204 })
    }
    if (input === WEBHOOK) {
      return new Response(null, { status: 202 })
    }
    return Response.json({ message: 'not found' }, { status: 404 })
  }
  const timers: Timers = { setTimeout: () => 0, clearTimeout: () => {}, now: () => NOW }
  configureRuntime({
    port: 0,
    fetch,
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    timers,
    clock: { now: () => NOW, sleep: async () => {} },
    random: () => 0.5
  })
  return { requests, sockets }
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** Answers HELLO with IDENTIFY and sends READY as the bot. */
function handshake(socket: FakeSocket): void {
  socket.server({ op: 10, d: { heartbeat_interval: 40_000 } })
  socket.server({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1', user: { id: '100', username: 'orcabot', bot: true } } })
}

const mention = {
  id: '400',
  channel_id: '200',
  guild_id: '900',
  channel_type: 0,
  author: { id: '1', username: 'ayse' },
  content: '<@100> deploy please',
  mentions: [{ id: '100', username: 'orcabot' }]
}

const reactions = (requests: Request[]): string[] =>
  requests
    .filter((request) => request.url.includes('/reactions/'))
    .map((request) => `${request.method} ${decodeURIComponent(new URL(request.url).pathname)}`)

let mounted: TestWorker | null = null

async function start(options: { config?: Record<string, unknown>; token?: string; secret?: string } = {}) {
  const network = fakeNetwork()
  const secrets: Record<string, string> = {}
  if (options.token) secrets.botToken = options.token
  if (options.secret) secrets.webhookSecret = options.secret
  const host = mockHost({
    storage: { config: { serverUrl: SERVER, ...options.config } },
    secrets,
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'agent.launch': { terminalId: 'term-1' },
      'statusBar.update': { ok: true },
      'notifications.show': { ok: true }
    }
  })
  mounted = await mountWorker(worker, { host })
  return { worker: mounted, ...network }
}

afterEach(async () => {
  await mounted?.deactivate()
  mounted = null
  configureRuntime()
})

describe('worker', () => {
  test('without a token it reports no-token and touches no network', async () => {
    const { worker: w, requests, sockets } = await start()
    const state = await w.request('state.get')
    assert.equal(state.connection.state, 'no-token')
    assert.equal(state.hasToken, false)
    assert.equal(requests.length, 0)
    assert.equal(sockets.length, 0)
  })

  test('token.set keeps the token in secrets, discovers the instance and identifies on the gateway', async () => {
    const { worker: w, requests, sockets } = await start()
    const state = await w.request('token.set', { token: 'Bot test-token' })
    assert.equal(state.hasToken, true)
    assert.equal(w.host.data().secrets.botToken, 'test-token')
    assert.equal('botToken' in w.host.data().storage, false)

    await until(() => sockets.length === 1, 'the gateway socket')
    assert.equal(sockets[0]!.url, 'wss://gateway.example.test/?v=1&encoding=json')
    assert.deepEqual(
      requests.map((request) => request.url),
      [`${SERVER}/.well-known/fluxer`, `${SERVER}/api/v1/users/@me`]
    )
    assert.equal(requests[1]!.headers.authorization, 'Bot test-token')

    handshake(sockets[0]!)
    assert.equal((sockets[0]!.sent[0]!.d as { token: string }).token, 'test-token')
    const ready = await w.request('state.get')
    assert.equal(ready.connection.state, 'ready')
    assert.equal(ready.connection.bot, 'orcabot')
    assert.equal(ready.mcp.listening, true)
  })

  test('agent path: a mention launches the agent with the ids, reacts 👀, and ✅ replaces it when the agent is done', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', extraInstructions: 'Be brief.' }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })

    await until(() => reactions(requests).length === 1, 'the 👀 reaction')
    const launches = w.host.callsOf('agent.launch') as { workspaceId: string; agent: string; prompt: string }[]
    assert.equal(launches.length, 1)
    assert.equal(launches[0]!.workspaceId, 'ws-1')
    assert.equal(launches[0]!.agent, 'claude')
    const prompt = launches[0]!.prompt
    assert.match(prompt, /"channel_id": "200"/)
    assert.match(prompt, /"message_id": "400"/)
    assert.match(prompt, /"reply_to": "400"/)
    assert.match(prompt, /"text": "deploy please"/)
    assert.match(prompt, /fluxer_post/)
    assert.match(prompt, /Be brief\./)
    assert.deepEqual(reactions(requests), ['PUT /api/v1/channels/200/messages/400/reactions/👀/@me'])

    // A replayed copy of the same message (after a resume) does not wake a second agent.
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: mention })

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'done',
      receivedAt: NOW,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: NOW }
    })
    await until(() => reactions(requests).length === 3, 'the ✅ swap')
    assert.deepEqual(reactions(requests), [
      'PUT /api/v1/channels/200/messages/400/reactions/👀/@me',
      'DELETE /api/v1/channels/200/messages/400/reactions/👀/@me',
      'PUT /api/v1/channels/200/messages/400/reactions/✅/@me'
    ])
    assert.equal(w.host.callsOf('agent.launch').length, 1)
    assert.equal((await w.request('state.get')).pendingReplies, 0)
  })

  test('webhook path: posts the event to the configured URL with a Standard Webhooks signature', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'webhook', webhookUrl: WEBHOOK, reactions: false }
    })
    await w.request('webhookSecret.set', { secret: SECRET })
    assert.equal(w.host.data().secrets.webhookSecret, SECRET)
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })

    await until(() => requests.some((request) => request.url === WEBHOOK), 'the webhook call')
    const call = requests.find((request) => request.url === WEBHOOK)!
    assert.equal(call.method, 'POST')
    const event = JSON.parse(call.body!) as Record<string, unknown>
    assert.equal(event.kind, 'mention')
    assert.equal(event.message_id, '400')
    assert.equal(event.channel_id, '200')
    const id = call.headers['webhook-id']!
    const timestamp = call.headers['webhook-timestamp']!
    assert.equal(timestamp, String(Math.floor(NOW / 1000)))
    const expected = createHmac('sha256', SECRET_BYTES).update(`${id}.${timestamp}.${call.body}`).digest('base64')
    assert.equal(call.headers['webhook-signature'], `v1,${expected}`)
    assert.deepEqual(reactions(requests), [])
    assert.equal(w.host.callsOf('agent.launch').length, 0)
  })

  test('config.save refuses bad values and keeps the old config; good values are stored', async () => {
    const { worker: w } = await start()
    await assert.rejects(w.request('config.save', { webhookUrl: 'http://hooks.example.test/w' }), /https/)
    await assert.rejects(w.request('config.save', { serverUrl: 'ftp://chat.example.test' }), /http\(s\) URL/)
    await assert.rejects(w.request('config.save', { allowedChannels: ['general'] }), /digits/)
    await assert.rejects(w.request('webhookSecret.set', { secret: 'not-a-secret' }), /whsec_/)
    assert.deepEqual(w.host.data().storage.config, { serverUrl: SERVER })

    const saved = await w.request('config.save', { trigger: 'agent', allowedChannels: ['200'], webhookUrl: WEBHOOK })
    assert.equal(saved.config.trigger, 'agent')
    assert.deepEqual(saved.config.allowedChannels, ['200'])
    const stored = w.host.data().storage.config as Record<string, unknown>
    assert.equal(stored.webhookUrl, WEBHOOK)
    assert.equal(stored.serverUrl, SERVER)
  })
})
