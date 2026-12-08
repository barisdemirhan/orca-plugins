import { createHash, createHmac } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** Extra routes a test adds to the fake Fluxer; null falls through to the defaults. */
let routes: ((url: URL, method: string, body: string | undefined) => Response | null) | null = null
/** What the worker reads as ~/.orca/bots. */
let botsDir = '/nonexistent/orca-bots'
/** Every timer the worker set, so a test can fire one by hand. */
let scheduled: { fn: () => void; ms: number }[] = []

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
    const extra = routes?.(url, method, typeof init?.body === 'string' ? init.body : undefined)
    if (extra) {
      return extra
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
  let slept = 0
  const timers: Timers = {
    setTimeout: (fn, ms) => {
      scheduled.push({ fn, ms })
      return scheduled.length
    },
    clearTimeout: () => {},
    now: () => NOW
  }
  configureRuntime({
    port: 0,
    fetch,
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    timers,
    // Sleeping moves the clock, so the REST limiter's waits end the way they do for real.
    clock: { now: () => NOW + slept, sleep: async (ms) => void (slept += Math.max(1, ms)) },
    random: () => 0.5,
    orcaBotsDir: botsDir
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
  routes = null
  scheduled = []
  if (botsDir.startsWith(tmpdir())) {
    await rm(botsDir, { recursive: true, force: true })
  }
  botsDir = '/nonexistent/orca-bots'
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

async function hoshiOnDisk(): Promise<void> {
  botsDir = await mkdtemp(join(tmpdir(), 'fluxer-bots-'))
  await mkdir(join(botsDir, 'hoshi'))
  await writeFile(join(botsDir, 'hoshi', 'bot.json'), JSON.stringify({ id: 'h-1', name: 'Hoshi', avatar: 'upload:x' }))
  await writeFile(join(botsDir, 'hoshi', 'avatar.png'), PNG)
}

/** One server; the member keeps what a write sends unless `drop` says Fluxer drops it. */
function guildRoutes(options: { dropAvatar?: boolean; dropNick?: boolean; limited?: boolean } = {}) {
  const member: { nick: string | null; avatar: string | null } = { nick: null, avatar: null }
  const patches: string[] = []
  routes = (url, method, body) => {
    if (url.pathname === '/api/v1/users/@me/guilds') {
      return Response.json([{ id: '900', name: 'Pars' }])
    }
    if (url.pathname !== '/api/v1/guilds/900/members/@me') {
      return null
    }
    if (method === 'PATCH') {
      if (options.limited) {
        return Response.json({ retry_after: 5, global: false }, { status: 429 })
      }
      const sent = JSON.parse(body ?? '{}') as { nick?: string; avatar?: string }
      patches.push(Object.keys(sent).sort().join(','))
      if (sent.nick && !options.dropNick) member.nick = sent.nick
      if (sent.avatar && !options.dropAvatar) member.avatar = 'avatar-hash'
    }
    return Response.json(member)
  }
  return { member, patches }
}

describe('identity sync', () => {
  test('on connect the Fluxer bot takes the Orca bot name and avatar per server, read back before it counts', async () => {
    await hoshiOnDisk()
    const fluxer = guildRoutes({ dropAvatar: true })
    const { worker: w, sockets } = await start({ token: 'test-token', config: { orcaBot: 'hoshi' } })
    await until(() => sockets.length === 1, 'the gateway socket')
    let state = await w.request('state.get')
    for (let tries = 0; tries < 200 && state.identity.status !== 'ok'; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      state = await w.request('state.get')
    }
    const identity = state.identity
    assert.equal(identity.status, 'ok')
    assert.equal(identity.targetName, 'Hoshi')
    assert.equal(identity.avatarSource, 'upload')
    assert.equal(identity.accountNameMatches, false)
    assert.deepEqual(identity.guilds, [
      { guildId: '900', guildName: 'Pars', nick: 'applied', avatar: 'feature-off', detail: null }
    ])
    assert.deepEqual(fluxer.patches, ['avatar,nick'])

    assert.match(identity.manualStep, /Developer → Applications → .* Bot profile: username Hoshi and avatar .*avatar\.png/)

    // Reconnect-style sync with nothing changed: no write at all.
    await w.request('config.save', { orcaBot: 'hoshi' })
    assert.deepEqual(fluxer.patches, ['avatar,nick'])

    // The manual command reads the member: the nickname is already right, so only the dropped
    // avatar is tried again.
    const again = await w.request('identity.sync')
    assert.deepEqual(fluxer.patches, ['avatar,nick', 'avatar'])
    assert.equal(again.identity.guilds[0]!.nick, 'applied')
    assert.equal(again.identity.guilds[0]!.avatar, 'feature-off')

    const stored = JSON.stringify(w.host.data().storage)
    assert.equal(stored.includes('test-token'), false)
    assert.equal(w.logs.join('\n').includes('test-token'), false)
  })

  test('429 retries at most three times, then waits for a manual sync', async () => {
    await hoshiOnDisk()
    guildRoutes({ limited: true })
    const { worker: w, sockets } = await start({ token: 'test-token', config: { orcaBot: 'Hoshi' } })
    await until(() => sockets.length === 1, 'the gateway socket')
    const first = await w.request('identity.sync')
    assert.equal(first.identity.status, 'error')
    assert.match(first.identity.error!, /rate limit/)
    assert.notEqual(first.identity.retryAt, null)
    for (let round = 0; round < 5; round += 1) {
      const retry = scheduled.filter((timer) => timer.ms === 5000)
      scheduled = scheduled.filter((timer) => timer.ms !== 5000)
      retry.forEach((timer) => timer.fn())
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const last = await w.request('state.get')
    assert.match(last.identity.error!, /kept rate limiting/)
    assert.equal(last.identity.retryAt, null)
    assert.equal(scheduled.filter((timer) => timer.ms === 5000).length, 0, 'no retry is left scheduled')
  })

  test('a renamed Orca bot or a new avatarRevision is picked up by the poll; an unchanged one sends nothing', async () => {
    await hoshiOnDisk()
    const fluxer = guildRoutes()
    const { worker: w, sockets, requests } = await start({ token: 'test-token', config: { orcaBot: 'hoshi' } })
    await until(() => sockets.length === 1, 'the gateway socket')
    await w.request('identity.sync')
    assert.deepEqual(fluxer.patches, ['avatar,nick'])
    const poll = () => {
      const timers = scheduled.filter((timer) => timer.ms === 60_000)
      scheduled = scheduled.filter((timer) => timer.ms !== 60_000)
      timers.forEach((timer) => timer.fn())
      return new Promise((resolve) => setTimeout(resolve, 30))
    }
    const before = requests.length
    await poll()
    assert.equal(requests.length, before, 'nothing changed, so no request went to Fluxer')

    await writeFile(join(botsDir, 'hoshi', 'bot.json'), JSON.stringify({ id: 'h-1', name: 'Hoshi2', avatar: 'upload:x', avatarRevision: 1 }))
    await poll()
    let state = await w.request('state.get')
    for (let tries = 0; tries < 100 && state.identity.targetName !== 'Hoshi2'; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      state = await w.request('state.get')
    }
    assert.equal(fluxer.member.nick, 'Hoshi2')
    assert.deepEqual(fluxer.patches, ['avatar,nick', 'nick'], 'the avatar bytes did not change, so only the name is sent')

    await writeFile(join(botsDir, 'hoshi', 'avatar.png'), Buffer.concat([PNG, Buffer.from([9])]))
    await writeFile(join(botsDir, 'hoshi', 'bot.json'), JSON.stringify({ id: 'h-1', name: 'Hoshi2', avatar: 'upload:x', avatarRevision: 2 }))
    await poll()
    await until(() => fluxer.patches.length === 3, 'the avatar write')
    assert.deepEqual(fluxer.patches, ['avatar,nick', 'nick', 'avatar'])
  })

  test('without CHANGE_NICKNAME the state says so', async () => {
    await hoshiOnDisk()
    const fluxer = guildRoutes({ dropNick: true })
    const { worker: w, sockets } = await start({ token: 'test-token', config: { orcaBot: 'hoshi' } })
    await until(() => sockets.length === 1, 'the gateway socket')
    const state = await w.request('identity.sync')
    assert.equal(state.identity.guilds[0]!.nick, 'no-permission')
    assert.equal(state.identity.guilds[0]!.avatar, 'applied')
    assert.equal(fluxer.member.nick, null)
  })

  test('identity.avatar hands the avatar file to a setup command on another machine', async () => {
    await hoshiOnDisk()
    guildRoutes()
    const { worker: w } = await start({ token: 'test-token', config: { orcaBot: 'hoshi' } })
    const code = await setupCode(w)
    const answer = await post(w, '/setup', { code, action: 'identity.avatar' })
    assert.equal(answer.status, 200)
    assert.equal(answer.json.fileName, 'Hoshi-fluxer-avatar.png')
    assert.equal(answer.json.dataUri, `data:image/png;base64,${PNG.toString('base64')}`)
  })

  test('no Orca bot chosen: identity is off and nothing is written', async () => {
    const fluxer = guildRoutes()
    const { worker: w } = await start({ token: 'test-token' })
    const state = await w.request('identity.sync')
    assert.equal(state.identity.status, 'off')
    assert.deepEqual(fluxer.patches, [])
  })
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

  test('dmAllowedUsers: a DM from a listed user wakes the agent, one from anyone else is dropped', async () => {
    const { worker: w, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', reactions: false, dmAllowedUsers: ['1'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const dm = (id: string, authorId: string) => ({
      id,
      channel_id: '700',
      guild_id: null,
      channel_type: 1,
      author: { id: authorId, username: `user${authorId}` },
      content: 'hello'
    })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('500', '2') })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: dm('501', '1') })
    await until(() => w.host.callsOf('agent.launch').length === 1, 'the allowed DM')
    const launches = w.host.callsOf('agent.launch') as { prompt: string }[]
    assert.match(launches[0]!.prompt, /"message_id": "501"/)
    // lastWake is recorded once the launch answers, a moment after the call.
    let state = await w.request('state.get')
    for (let tries = 0; tries < 200 && state.lastWake === null; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      state = await w.request('state.get')
    }
    assert.equal(state.lastWake?.messageId, '501')
  })

  test('config.save refuses bad values and keeps the old config; good values are stored', async () => {
    const { worker: w } = await start()
    await assert.rejects(w.request('config.save', { webhookUrl: 'http://hooks.example.test/w' }), /https/)
    await assert.rejects(w.request('config.save', { serverUrl: 'ftp://chat.example.test' }), /http\(s\) URL/)
    await assert.rejects(w.request('config.save', { allowedChannels: ['general'] }), /digits/)
    await assert.rejects(w.request('config.save', { dmAllowedUsers: ['@ayse'] }), /digits/)
    await assert.rejects(w.request('config.save', { dmAllowedUsers: '1' as unknown as string[] }), /list/)
    await assert.rejects(w.request('webhookSecret.set', { secret: 'not-a-secret' }), /whsec_/)
    assert.deepEqual(w.host.data().storage.config, { serverUrl: SERVER })

    assert.deepEqual((await w.request('state.get')).config.dmAllowedUsers, [], 'empty by default')
    const saved = await w.request('config.save', {
      trigger: 'agent',
      allowedChannels: ['200'],
      dmAllowedUsers: ['1', '2'],
      webhookUrl: WEBHOOK
    })
    assert.equal(saved.config.trigger, 'agent')
    assert.deepEqual(saved.config.allowedChannels, ['200'])
    assert.deepEqual(saved.config.dmAllowedUsers, ['1', '2'])
    const stored = w.host.data().storage.config as Record<string, unknown>
    assert.equal(stored.webhookUrl, WEBHOOK)
    assert.equal(stored.serverUrl, SERVER)
  })
})

// ---- headless setup (a windowless `orca serve`) ----

const FAKE_TOKEN = 'fake-bot-token-0123456789'

async function post(
  w: TestWorker,
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const base = new URL((await w.request('state.get')).mcp.url).origin
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // Not JSON; callers look at the status.
  }
  return { status: response.status, text, json }
}

/** Makes a setup code and reads it back from the plugin log, as `orca plugin logs` would. */
async function setupCode(w: TestWorker): Promise<string> {
  const made = await post(w, '/setup/code', {})
  assert.equal(made.status, 200)
  const line = [...w.logs].reverse().find((entry) => entry.includes('Setup code:'))
  const code = /Setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(line ?? '')?.[1]
  assert.ok(code, 'the setup code is in the log')
  assert.equal(made.text.includes(code), false, 'the code is never in the HTTP answer')
  return code
}

describe('headless setup', () => {
  test('the server listens without a token; /setup refuses without a valid code and voids a code after five misses', async () => {
    const { worker: w, requests } = await start()
    const state = await w.request('state.get')
    assert.equal(state.mcp.listening, true)
    assert.equal(state.connection.state, 'no-token')

    assert.equal((await post(w, '/setup', { code: 'AAAA-AAAA', action: 'state.get' })).status, 401)
    const code = await setupCode(w)
    assert.equal((await post(w, '/setup/code', {})).status, 429, 'a second code right away is refused')
    for (let miss = 0; miss < 5; miss += 1) {
      assert.equal((await post(w, '/setup', { code: 'WRNG-CODE', action: 'state.get' })).status, 401)
    }
    assert.equal((await post(w, '/setup', { code, action: 'state.get' })).status, 401, 'the right code is void now')
    assert.equal(requests.length, 0)
  })

  test('/setup accepts only loopback JSON requests', async () => {
    const { worker: w } = await start()
    const code = await setupCode(w)
    const form = await post(w, '/setup', `code=${code}&action=state.get`, {
      'content-type': 'application/x-www-form-urlencoded'
    })
    assert.equal(form.status, 415)
    const crossSite = await post(w, '/setup', { code, action: 'state.get' }, { origin: 'https://evil.example.test' })
    assert.equal(crossSite.status, 403)
    const ok = await post(w, '/setup', { code, action: 'state.get' })
    assert.equal(ok.status, 200)
    assert.equal((ok.json.connection as { state: string }).state, 'no-token')
  })

  test('a shell sets server, trigger, token and signing secret; secrets reach only plugin secrets, never the log or an answer', async () => {
    const { worker: w, sockets } = await start({ config: {} })
    const code = await setupCode(w)
    const run = (action: string, input?: unknown) => post(w, '/setup', { code, action, input })

    const config = await run('config.save', { serverUrl: SERVER, trigger: 'webhook', webhookUrl: WEBHOOK })
    assert.equal(config.status, 200)
    assert.equal((config.json.config as { serverUrl: string }).serverUrl, SERVER)

    const bad = await run('token.set', { token: 'two words' })
    assert.equal(bad.status, 400)
    assert.equal(bad.text.includes('two words'), false, 'a refused value is not echoed')

    const token = await run('token.set', { token: FAKE_TOKEN })
    assert.equal(token.status, 200)
    assert.equal(token.json.hasToken, true)
    const secret = await run('webhookSecret.set', { secret: SECRET })
    assert.equal(secret.status, 200)
    assert.equal(secret.json.hasWebhookSecret, true)
    const badSecret = await run('webhookSecret.set', { secret: 'whsec_short' })
    assert.equal(badSecret.status, 400)

    assert.equal(w.host.data().secrets.botToken, FAKE_TOKEN)
    assert.equal(w.host.data().secrets.webhookSecret, SECRET)
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const status = await run('state.get')
    assert.equal((status.json.connection as { state: string }).state, 'ready')

    const everything = [
      ...w.logs,
      JSON.stringify(w.host.data().storage),
      JSON.stringify(w.posts),
      config.text,
      bad.text,
      token.text,
      secret.text,
      badSecret.text,
      status.text
    ].join('\n')
    for (const value of [FAKE_TOKEN, SECRET, SECRET_BYTES.toString('base64'), 'whsec_short']) {
      assert.equal(everything.includes(value), false, 'a secret leaked into a log, storage or an answer')
    }
    assert.ok(w.logs.some((line) => line === 'setup: token.set done'))
  })

  test('token.clear keeps the setup and MCP server listening', async () => {
    const { worker: w } = await start({ token: FAKE_TOKEN })
    const code = await setupCode(w)
    const cleared = await post(w, '/setup', { code, action: 'token.clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.hasToken, false)
    assert.equal((cleared.json.mcp as { listening: boolean }).listening, true)
    assert.equal((await post(w, '/setup', { code, action: 'state.get' })).status, 200)
  })

  test('oauth.approve signs Orca in from a shell: the returned address carries a code that buys a working bearer token', async () => {
    const { worker: w } = await start()
    const setup = await setupCode(w)
    const base = new URL((await w.request('state.get')).mcp.url).origin
    const redirectUri = 'http://127.0.0.1:47123/callback'
    const registered = await post(w, '/oauth/register', { redirect_uris: [redirectUri], client_name: 'Orca' })
    assert.equal(registered.status, 201)
    const clientId = registered.json.client_id as string

    const verifier = 'v'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorize = new URL(`${base}/oauth/authorize`)
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'state-123',
      resource: `${base}/mcp`
    })) {
      authorize.searchParams.set(name, value)
    }

    const wrong = await post(w, '/setup', {
      code: setup,
      action: 'oauth.approve',
      input: { authorizationUrl: authorize.toString().replace(clientId, 'fluxer-unknown') }
    })
    assert.equal(wrong.status, 400)

    const approved = await post(w, '/setup', {
      code: setup,
      action: 'oauth.approve',
      input: { authorizationUrl: authorize.toString() }
    })
    assert.equal(approved.status, 200)
    const landed = new URL(approved.json.redirect as string)
    assert.equal(`${landed.origin}${landed.pathname}`, redirectUri)
    assert.equal(landed.searchParams.get('state'), 'state-123')
    assert.equal(landed.searchParams.get('iss'), base)
    assert.equal(w.logs.some((line) => line.includes(landed.searchParams.get('code')!)), false)

    const tokenResponse = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: landed.searchParams.get('code')!,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri
      })
    })
    assert.equal(tokenResponse.status, 200)
    const { access_token: access } = (await tokenResponse.json()) as { access_token: string }
    const tools = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    assert.equal(tools.status, 200)
    const listed = (await tools.json()) as { result: { tools: { name: string }[] } }
    assert.ok(listed.result.tools.some((tool) => tool.name === 'fluxer_post'))
  })
})
