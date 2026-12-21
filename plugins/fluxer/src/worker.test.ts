import { createHash, createHmac } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { SocketLike, Timers } from './fluxer/gateway'
import type { FetchLike } from './fluxer/instance'
import * as worker from './worker'
import { configureRuntime } from './worker'
import { BOT_PERMISSIONS } from './permissions'

const NOW = 1_700_000_000_000
const SERVER = 'https://chat.example.test'
const APP_ID = '555000'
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
let scheduled: { fn: () => void; ms: number; id: number }[] = []
let timerSeq = 0
/** Where the worker writes its setup code: a fresh temp folder per test, never the real ~/.orca. */
let setupDir = ''
/** Moves the worker's clock forward, for expiry tests. */
let skew = 0

/** Fake network: only *.example.test answers, so nothing can reach a real server. */
function fakeNetwork(downloads = 'downloads') {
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
    if (input === `${SERVER}/api/v1/applications/@me`) {
      return Response.json({ id: APP_ID, name: 'Hoshi' })
    }
    if (url.pathname.includes('/reactions/') || url.pathname.endsWith('/typing')) {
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
      timerSeq += 1
      scheduled.push({ fn, ms, id: timerSeq })
      return timerSeq
    },
    // Cancels like the real clock does, so a cleared retry never shows up as a second one.
    clearTimeout: (id) => {
      scheduled = scheduled.filter((timer) => timer.id !== id)
    },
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
    clock: { now: () => NOW + slept + skew, sleep: async (ms) => void (slept += Math.max(1, ms)) },
    random: () => 0.5,
    orcaBotsDir: botsDir,
    setupDir,
    downloadDir: join(setupDir, downloads)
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

/** Polls the worker's state until `check` holds; no fixed sleeps. */
async function untilState(
  w: TestWorker,
  check: (state: { identity: { status: string; error: string | null } }) => boolean,
  what: string
): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (check(await w.request('state.get'))) {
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

async function start(options: { config?: Record<string, unknown>; token?: string; secret?: string; keepSetupDir?: boolean; downloads?: string; results?: Record<string, unknown> } = {}) {
  if (!options.keepSetupDir || setupDir === '') {
    setupDir = join(await mkdtemp(join(tmpdir(), 'fluxer-setupdir-')), 'fluxer')
  }
  const network = fakeNetwork(options.downloads)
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
      'notifications.show': { ok: true },
      ...options.results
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
  skew = 0
  if (botsDir.startsWith(tmpdir())) {
    await rm(botsDir, { recursive: true, force: true })
  }
  botsDir = '/nonexistent/orca-bots'
  if (setupDir.startsWith(tmpdir())) {
    await rm(dirname(setupDir), { recursive: true, force: true })
  }
  setupDir = ''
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
    assert.match(first.identity.error!, /\(1\/3\)/)
    // Each round fires the one retry timer and waits for the state that retry leads to, so the
    // test does not depend on how long a retry takes.
    const fireRetry = () => {
      const retry = scheduled.filter((timer) => timer.ms === 5000)
      assert.equal(retry.length, 1, 'exactly one retry is scheduled')
      scheduled = scheduled.filter((timer) => timer.ms !== 5000)
      retry[0]!.fn()
    }
    for (const expected of [/\(2\/3\)/, /\(3\/3\)/, /kept rate limiting/]) {
      fireRetry()
      await untilState(w, (state) => state.identity.status === 'error' && expected.test(state.identity.error ?? ''), `identity error ${expected}`)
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
    const code = await setupSession(w)
    const answer = await post(w, '/setup', { session: code, action: 'identity.avatar' })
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
      [`${SERVER}/.well-known/fluxer`, `${SERVER}/api/v1/users/@me`, `${SERVER}/api/v1/applications/@me`]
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

  test('agent path: a failed agent leaves ⚠️ and a short reply notice on the message', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })
    await until(() => reactions(requests).length === 1, 'the 👀 reaction')
    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'done',
      receivedAt: NOW,
      mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: NOW }
    })
    await until(() => reactions(requests).some((line) => line.includes('⚠️')), 'the ⚠️ reaction')
    await until(() => requests.some((request) => request.method === 'POST' && request.url.endsWith('/channels/200/messages')), 'the notice')
    const notice = requests.find((request) => request.method === 'POST' && request.url.endsWith('/channels/200/messages'))!
    assert.match(String(notice.body), /stopped before it could answer/)
    assert.match(String(notice.body), /"message_id":"400"/)
  })

  test('/setup may narrow who can wake the bot but not widen it; the panel does both', async () => {
    const { worker: w } = await start({ config: {} })
    const code = await setupSession(w)
    const run = (input: unknown) => post(w, '/setup', { session: code, action: 'config.save', input })
    // Old configs without the fields behave as today.
    const first = (await w.request('state.get')) as { config: Record<string, unknown> }
    assert.equal(first.config.onlyInThreads, false)
    assert.deepEqual(first.config.allowedRoles, [])

    assert.equal((await run({ onlyInThreads: true, allowedRoles: ['11', '12'], allowedUsers: ['5'], blockedUsers: ['9'] })).status, 200)
    for (const widen of [{ onlyInThreads: false }, { allowedRoles: ['11', '13'] }, { allowedRoles: [] }, { allowedUsers: [] }, { blockedUsers: [] }]) {
      const refused = await run(widen)
      assert.equal(refused.status, 400, JSON.stringify(widen))
      assert.match(String(refused.json.error), /can only narrow/)
    }
    assert.equal((await run({ allowedRoles: ['11'], blockedUsers: ['9', '10'] })).status, 200)
    // The panel's save is unrestricted.
    const saved = (await w.request('config.save', { allowedRoles: [], onlyInThreads: false })) as { config: { allowedRoles: string[] } }
    assert.deepEqual(saved.config.allowedRoles, [])
    await assert.rejects(w.request('config.save', { allowedRoles: ['admins'] }), /digits/)
  })

  test('/setup cannot widen through the other list, and refuses ids it would have to drop', async () => {
    const { worker: w } = await start({ config: { allowedUsers: ['5'] } })
    const code = await setupSession(w)
    const run = (input: unknown) => post(w, '/setup', { session: code, action: 'config.save', input })
    assert.match(String((await run({ allowedRoles: ['77'] })).json.error), /can only narrow allowedRoles/)
    await w.request('config.save', { allowedUsers: [], allowedRoles: ['77'] })
    assert.match(String((await run({ allowedUsers: ['5'] })).json.error), /can only narrow allowedUsers/)

    const many = Array.from({ length: 101 }, (_, index) => String(1000 + index))
    for (const input of [{ blockedUsers: [9] }, { blockedUsers: many }, { allowedChannels: '123' }, { onlyInThreads: 'no' }]) {
      assert.equal((await run(input)).status, 400, JSON.stringify(input).slice(0, 60))
    }
    await assert.rejects(w.request('config.save', { dmAllowedUsers: many }), /at most 100/)
    const state = (await w.request('state.get')) as { config: { allowedRoles: string[]; blockedUsers: string[] } }
    assert.deepEqual([state.config.allowedRoles, state.config.blockedUsers], [['77'], []])
  })

  test('a mention from a user who may not ask is ignored; a role holder is answered', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', allowedRoles: ['77'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '801' } })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...mention, id: '802', member: { roles: ['77'] } } })
    await until(() => reactions(requests).length === 1, 'one reaction')
    assert.deepEqual(reactions(requests), ['PUT /api/v1/channels/200/messages/802/reactions/👀/@me'])
    assert.equal(w.host.callsOf('agent.launch').length, 1)
  })

  test('an owner may always ask in a channel, even with a role list that does not include them', async () => {
    const { worker: w, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', allowedRoles: ['77'], ownerUsers: ['1'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '811' } })
    await until(() => w.host.callsOf('agent.launch').length === 1, 'the owner wake')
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
): Promise<{ status: number; text: string; json: Record<string, unknown>; headers: Headers }> {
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
  return { status: response.status, text, json, headers: response.headers }
}

/**
 * Makes a setup code and reads it from the file the worker wrote: the reply never carries it, and
 * the plugin log never names it.
 */
async function setupCode(w: TestWorker): Promise<string> {
  const made = await post(w, '/setup/code', {})
  assert.equal(made.status, 200)
  const code = (await readFile(join(setupDir, 'setup-code'), 'utf8')).trim()
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
  for (const form of [code, code.replace('-', '')]) {
    assert.equal(made.text.includes(form), false, 'the /setup/code reply carries the code')
    assert.equal(w.logs.join('\n').includes(form), false, 'the setup code reached the plugin log')
  }
  return code
}

/** Uses a fresh setup code once and returns the setup session its first use gave back. */
async function setupSession(w: TestWorker): Promise<string> {
  const code = await setupCode(w)
  const first = await post(w, '/setup', { code, action: 'state.get' })
  assert.equal(first.status, 200)
  const session = first.headers.get('fluxer-setup-session')
  assert.ok(session, 'the first use of a setup code gave no session')
  return session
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
    const code = await setupSession(w)
    const run = (action: string, input?: unknown) => post(w, '/setup', { session: code, action, input })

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
    const code = await setupSession(w)
    const cleared = await post(w, '/setup', { session: code, action: 'token.clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.hasToken, false)
    assert.equal((cleared.json.mcp as { listening: boolean }).listening, true)
    assert.equal((await post(w, '/setup', { session: code, action: 'state.get' })).status, 200)
  })

  test('oauth.approve signs Orca in from a shell: the returned address carries a code that buys a working bearer token', async () => {
    const { worker: w } = await start()
    const setup = await setupSession(w)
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
      session: setup,
      action: 'oauth.approve',
      input: { authorizationUrl: authorize.toString().replace(clientId, 'fluxer-unknown') }
    })
    assert.equal(wrong.status, 400)

    const approved = await post(w, '/setup', {
      session: setup,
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

/** Signs in to the MCP server the way Orca does after oauth.approve; returns a bearer token. */
async function mcpBearer(w: TestWorker, setup?: string): Promise<string> {
  setup ??= await setupSession(w)
  const base = new URL((await w.request('state.get')).mcp.url).origin
  const redirectUri = 'http://127.0.0.1:47123/callback'
  const registered = await post(w, '/oauth/register', { redirect_uris: [redirectUri], client_name: 'Orca' })
  const clientId = registered.json.client_id as string
  const verifier = 'v'.repeat(64)
  const authorize = new URL(`${base}/oauth/authorize`)
  for (const [name, value] of Object.entries({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 's',
    resource: `${base}/mcp`
  })) {
    authorize.searchParams.set(name, value)
  }
  const approved = await post(w, '/setup', { session: setup, action: 'oauth.approve', input: { authorizationUrl: authorize.toString() } })
  const code = new URL(approved.json.redirect as string).searchParams.get('code')!
  const token = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri })
  })
  return ((await token.json()) as { access_token: string }).access_token
}

/** Opens an MCP session the way a client does: initialize, then the Mcp-Session-Id it got back. */
async function mcpSession(w: TestWorker, bearer: string): Promise<string> {
  const base = new URL((await w.request('state.get')).mcp.url).origin
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  })
  assert.equal(response.status, 200)
  const session = response.headers.get('mcp-session-id')
  assert.ok(session, 'initialize gave no Mcp-Session-Id')
  return session
}

async function callTool(
  w: TestWorker,
  bearer: string,
  name: string,
  args: Record<string, unknown>,
  session?: string
): Promise<{ status: number; text: string; isError: boolean }> {
  const base = new URL((await w.request('state.get')).mcp.url).origin
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${bearer}`,
      ...(session ? { 'mcp-session-id': session } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  if (response.status !== 200) {
    return { status: response.status, text: await response.text(), isError: true }
  }
  const body = (await response.json()) as { result: { content: { text: string }[]; isError: boolean } }
  return { status: 200, text: body.result.content.map((part) => part.text).join('\n'), isError: body.result.isError }
}

const dm = (id: string, authorId: string, content: string) => ({
  id,
  channel_id: '700',
  guild_id: null,
  channel_type: 1,
  author: { id: authorId, username: `user${authorId}` },
  content
})

const prompts = (w: TestWorker): string[] => (w.host.callsOf('agent.launch') as { prompt: string }[]).map((call) => call.prompt)

describe('invite link', () => {
  test('the invite link carries the application id from Fluxer and the permission integer', async () => {
    const { worker: w, sockets } = await start({ token: FAKE_TOKEN })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const { invite } = await w.request('state.get')
    assert.equal(invite.applicationId, APP_ID)
    assert.equal(invite.permissions, BOT_PERMISSIONS)
    assert.equal(invite.url, `${SERVER}/oauth2/authorize?client_id=${APP_ID}&scope=bot&permissions=${BOT_PERMISSIONS}`)
    assert.equal(invite.error, null)
  })

  test('when Fluxer hides the application, the id in the settings builds the link and the error is shown without it', async () => {
    routes = (url) => (url.pathname === '/api/v1/applications/@me' ? Response.json({ message: 'nope' }, { status: 403 }) : null)
    const { worker: w, sockets } = await start({ token: FAKE_TOKEN })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    let { invite } = await w.request('state.get')
    assert.equal(invite.url, null)
    assert.match(invite.error ?? '', /application id/)
    await w.request('config.save', { applicationId: '777' })
    invite = (await w.request('state.get')).invite
    assert.equal(invite.url, `${SERVER}/oauth2/authorize?client_id=777&scope=bot&permissions=${BOT_PERMISSIONS}`)
  })
})

describe('owner pairing', () => {
  async function waiting() {
    const started = await start({ token: FAKE_TOKEN, config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' } })
    await until(() => started.sockets.length === 1, 'the gateway socket')
    handshake(started.sockets[0]!)
    const setup = await setupSession(started.worker)
    const claim = await post(started.worker, '/setup', { session: setup, action: 'owner.claim' })
    assert.equal(claim.status, 200)
    const code = claim.json.code as string
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    return { ...started, code, setup }
  }

  test('the first DM with the code pairs its sender; other DMs meanwhile and the code itself never reach the agent', async () => {
    const { worker: w, sockets, requests, code, setup } = await waiting()
    const send = (s: number, message: unknown) => sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s, d: message })
    send(2, dm('601', '7', 'hello, who are you?'))
    send(3, dm('602', '7', 'ABCD-EFGH'))
    await until(() => reactions(requests).some((line) => line.includes('/602/reactions/⚠️')), 'the wrong-code reaction')
    send(4, dm('603', '7', code.toLowerCase().replace('-', '')))
    await until(() => reactions(requests).some((line) => line.includes('/603/reactions/✅')), 'the paired reaction')

    const state = await w.request('state.get')
    assert.deepEqual(state.owner.users, [{ id: '7', name: 'user7' }])
    assert.equal(state.owner.adminTools, true)
    assert.equal(state.owner.claimPending, false)
    assert.deepEqual(state.config.ownerUsers, ['7'])
    assert.deepEqual(state.config.dmAllowedUsers, ['7'])
    assert.equal(state.config.respondToDMs, true)

    // The code works once: a second sender with it is just a stranger's DM.
    send(5, dm('604', '8', code))
    // The new owner's next DM wakes the agent with an admin grant.
    send(6, dm('605', '7', 'pin the release notes'))
    await until(() => prompts(w).length === 1, 'the owner wake')
    assert.match(prompts(w)[0]!, /"message_id": "605"/)
    assert.match(prompts(w)[0]!, /"admin_grant": "/)
    assert.equal((await w.request('state.get')).config.ownerUsers.length, 1)

    const status = await post(w, '/setup', { session: setup, action: 'owner.status' })
    assert.deepEqual((status.json.users as unknown[])[0], { id: '7', name: 'user7' })
    const seenByAgent = [...prompts(w), (await callTool(w, await mcpBearer(w, setup), 'fluxer_find', {})).text].join('\n')
    const recorded = [...w.logs, JSON.stringify(w.host.data().storage), JSON.stringify(w.posts)].join('\n')
    for (const form of [code, code.replace('-', ''), code.toLowerCase().replace('-', '')]) {
      assert.equal(seenByAgent.includes(form), false, 'the pairing code reached the agent')
      assert.equal(recorded.includes(form), false, 'the pairing code reached a log or storage')
    }
    assert.ok(w.logs.includes('owner paired: user7 (7)'))
  })

  test('a mention in a channel can pair too; five wrong codes void the claim', async () => {
    const { worker: w, sockets, code } = await waiting()
    for (let attempt = 0; attempt < 5; attempt += 1) {
      sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2 + attempt, d: { ...mention, id: `70${attempt}`, content: '<@100> WRNG-CDE2' } })
    }
    await until(() => w.logs.some((line) => line.includes('too many wrong codes')), 'the void')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 9, d: { ...mention, id: '709', content: `<@100> ${code}` } })
    await until(() => prompts(w).length === 1, 'the plain mention')
    const state = await w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, [])
    assert.equal(state.owner.claimPending, false)
    // After the void the message is an ordinary mention; the agent gets the text, as for anyone.
    assert.equal(prompts(w)[0]!.includes(`"admin_grant":`), false)
  })

  test('an expired code pairs nobody; it is then plain text', async () => {
    const { worker: w, sockets, code } = await waiting()
    skew = 11 * 60 * 1000
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '801', content: `<@100> ${code}` } })
    await until(() => prompts(w).length === 1, 'the mention')
    const state = await w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, [])
    assert.equal(state.owner.claimPending, false)
    assert.equal(prompts(w)[0]!.includes(`"admin_grant":`), false)
  })
  test('in a DM, code + extra text and code + period are held back with a reaction, not counted as wrong tries; the code still pairs', async () => {
    const { worker: w, sockets, requests, code } = await waiting()
    const send = (s: number, message: unknown) => sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s, d: message })
    send(2, dm('613', '7', `${code} please`))
    send(3, dm('614', '7', `${code.toLowerCase()}.`))
    for (let i = 0; i < 4; i += 1) send(4 + i, dm(`62${i}`, '7', `my code is ${code}!`))
    // A plain mention meanwhile still reaches the agent: only the code is held back.
    send(9, { ...mention, id: '615', content: '<@100> what is the strength of this plan?' })
    await until(
      () => ['613', '614', '623'].every((id) => reactions(requests).some((line) => line.includes(`/${id}/reactions/⚠️`))),
      'the reactions'
    )
    await until(() => prompts(w).length === 1, 'the plain mention')
    assert.match(prompts(w)[0]!, /"message_id": "615"/)
    let state = await w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, [], 'a code with extra text paired someone')
    assert.equal(state.owner.claimPending, true, 'six DMs with the code voided it')
    assert.equal(state.owner.claimEnded, null)
    const seen = [...prompts(w), JSON.stringify(w.host.data().storage), ...w.logs].join('\n')
    for (const form of [code, code.replace('-', ''), code.toLowerCase()]) {
      assert.equal(seen.includes(form), false, 'the code reached the agent, storage or the log')
    }
    // The same person then DMs the code alone and pairs.
    send(10, dm('616', '7', code))
    await until(() => reactions(requests).some((line) => line.includes('/616/reactions/✅')), 'the pairing')
    state = await w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, ['7'])
  })

  test('the code with extra text in a channel voids it at once; the same code sent alone then pairs nobody', async () => {
    const { worker: w, sockets, requests, code } = await waiting()
    const send = (s: number, message: unknown) => sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s, d: message })
    send(2, { ...mention, id: '611', content: `<@100> ${code} lütfen` })
    await until(() => reactions(requests).some((line) => line.includes('/611/reactions/⚠️')), 'the reaction')
    let state = await w.request('state.get')
    assert.equal(state.owner.claimPending, false)
    assert.equal(state.owner.claimEnded, 'exposed')
    assert.ok(w.logs.includes('owner pairing: the code appeared in a channel message; the code is void'))
    // Someone who saw it sends it alone: a dead code, so an ordinary mention.
    send(3, { ...mention, id: '612', author: { id: '2', username: 'mehmet' }, content: `<@100> ${code}` })
    await until(() => prompts(w).length === 1, 'the second mention')
    assert.match(prompts(w)[0]!, /"message_id": "612"/)
    state = await w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, [])
    assert.equal(prompts(w)[0]!.includes(`"admin_grant":`), false)
    assert.equal(reactions(requests).some((line) => line.includes('/612/reactions/✅')), false)
    // A new code clears the reason.
    await w.request('owner.claim')
    assert.equal((await w.request('state.get')).owner.claimEnded, null)
  })

  test('the code in an ordinary channel message that does not address the bot voids it too', async () => {
    const { worker: w, sockets, requests, code } = await waiting()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '631', mentions: [], author: { id: '2', username: 'mehmet' }, content: `ayse said ${code.toLowerCase()} earlier` } })
    await until(() => reactions(requests).some((line) => line.includes('/631/reactions/⚠️')), 'the reaction')
    const state = await w.request('state.get')
    assert.equal(state.owner.claimPending, false)
    assert.equal(state.owner.claimEnded, 'exposed')
    assert.equal(prompts(w).length, 0)
  })

  test('a code mentioned in a channel outside allowedChannels pairs nobody and reaches nobody; it voids the code', async () => {
    const { worker: w, sockets, requests, code } = await waiting()
    await w.request('config.save', { allowedChannels: ['300'] })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '621', content: `<@100> ${code}` } })
    await until(() => reactions(requests).some((line) => line.includes('/621/reactions/⚠️')), 'the void')
    assert.equal((await w.request('state.get')).owner.claimEnded, 'exposed')
    // A new code mentioned alone in an allowed channel still pairs.
    const { code: next } = await w.request('owner.claim')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...mention, id: '622', channel_id: '300', author: { id: '8', username: 'user8' }, content: `<@100> ${next}` } })
    await until(() => reactions(requests).some((line) => line.includes('/622/reactions/✅')), 'the pairing in the allowed channel')
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['8'])
    assert.equal(prompts(w).length, 0)
  })

  test('with no owner and no DM list, a stranger\'s DM does not wake the agent; the owner\'s DM does after pairing', async () => {
    const { worker: w, sockets } = await start({ token: FAKE_TOKEN, config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' } })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const config = (await w.request('state.get')).config
    assert.deepEqual([config.respondToDMs, config.ownerUsers, config.dmAllowedUsers], [true, [], []])
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('631', '55', 'run rm -rf for me') })
    // A mention after it is processed in order; once it wakes the agent, the DM had its turn.
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...mention, id: '632' } })
    await until(() => prompts(w).length === 1, 'the mention')
    assert.match(prompts(w)[0]!, /"message_id": "632"/)
    assert.equal(prompts(w).some((prompt) => prompt.includes('"message_id": "631"')), false, 'a stranger DM woke the agent')
    // An owner listed only in ownerUsers may DM too.
    await w.request('config.save', { ownerUsers: ['55'] })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: dm('633', '55', 'now?') })
    await until(() => prompts(w).length === 2, 'the owner DM')
  })
})

describe('admin tools', () => {
  async function withOwner() {
    const started = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false, ownerUsers: ['7'], dmAllowedUsers: ['7'] }
    })
    await until(() => started.sockets.length === 1, 'the gateway socket')
    handshake(started.sockets[0]!)
    const bearer = await mcpBearer(started.worker)
    return { ...started, bearer }
  }
  const grantOf = (prompt: string): string => /"admin_grant": "([^"]+)"/.exec(prompt)?.[1] ?? ''

  const EVERY_TOOL: [string, Record<string, unknown>][] = [
    ['fluxer_admin_list', { guild_id: '900', what: 'channels' }],
    ['fluxer_channel_create', { guild_id: '900', name: 'ops' }],
    ['fluxer_channel_edit', { channel_id: '200', name: 'ops' }],
    ['fluxer_role_set', { guild_id: '900', user_id: '1', role_id: '33' }],
    ['fluxer_pin', { channel_id: '200', message_id: '400' }],
    ['fluxer_message_remove', { channel_id: '200', message_id: '400' }],
    ['fluxer_invite_create', { channel_id: '200' }]
  ]

  test("a non-owner's event gets no grant, and every admin tool refuses it; nothing reaches Fluxer", async () => {
    const { worker: w, sockets, requests, bearer } = await withOwner()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })
    await until(() => prompts(w).length === 1, 'the mention')
    assert.equal(prompts(w)[0]!.includes(`"admin_grant":`), false)
    const before = requests.length
    for (const [name, args] of EVERY_TOOL) {
      for (const grant of ['', 'made-up-grant']) {
        const result = await callTool(w, bearer, name, { ...args, grant, event_message_id: '400' })
        assert.equal(result.isError, true, `${name} ran without a grant`)
        assert.match(result.text, /admin_grant of an owner's message/)
      }
    }
    assert.equal(requests.length, before)
  })

  test("an owner's event works; its grant is bound to that message, expires, and fluxer_find never shows it", async () => {
    const pins: string[] = []
    routes = (url, method) => {
      if (url.pathname.startsWith('/api/v1/channels/700/pins/')) {
        pins.push(`${method} ${url.pathname}`)
        return new Response(null, { status: 204 })
      }
      return null
    }
    const { worker: w, sockets, bearer } = await withOwner()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('901', '7', 'pin this') })
    await until(() => prompts(w).length === 1, 'the owner wake')
    const grant = grantOf(prompts(w)[0]!)
    assert.ok(grant.length >= 30)

    const pinned = await callTool(w, bearer, 'fluxer_pin', { grant, event_message_id: '901', channel_id: '700', message_id: '901' })
    assert.equal(pinned.isError, false, pinned.text)
    assert.deepEqual(pins, ['PUT /api/v1/channels/700/pins/901'])

    const other = await callTool(w, bearer, 'fluxer_pin', { grant, event_message_id: '400', channel_id: '700', message_id: '901' })
    assert.equal(other.isError, true)
    assert.match(other.text, /belongs to another message/)

    const found = await callTool(w, bearer, 'fluxer_find', {})
    assert.equal(found.isError, false)
    assert.match(found.text, /901/)
    assert.equal(found.text.includes(grant), false)
    assert.equal(found.text.includes('admin_grant'), false)
    assert.equal(w.logs.join('\n').includes(grant), false)

    skew = 16 * 60 * 1000
    const late = await callTool(w, bearer, 'fluxer_pin', { grant, event_message_id: '901', channel_id: '700', message_id: '901' })
    assert.equal(late.isError, true)
    assert.match(late.text, /expired/)
    assert.equal(pins.length, 1)
  })

  test('a Fluxer 403 names the missing permission', async () => {
    routes = (url, method) =>
      url.pathname === '/api/v1/guilds/900/channels' && method === 'POST'
        ? Response.json({ code: 'MISSING_PERMISSIONS', message: 'Missing Permissions' }, { status: 403 })
        : null
    const { worker: w, sockets, bearer } = await withOwner()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('902', '7', 'make a channel') })
    await until(() => prompts(w).length === 1, 'the owner wake')
    const result = await callTool(w, bearer, 'fluxer_channel_create', {
      grant: grantOf(prompts(w)[0]!),
      event_message_id: '902',
      guild_id: '900',
      name: 'ops'
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /lacks the MANAGE_CHANNELS permission/)
  })

  test('with no owner the admin tools are off, even with a grant issued earlier', async () => {
    const { worker: w, sockets, bearer } = await withOwner()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('903', '7', 'list the roles') })
    await until(() => prompts(w).length === 1, 'the owner wake')
    await w.request('config.save', { ownerUsers: [] })
    const result = await callTool(w, bearer, 'fluxer_admin_list', {
      grant: grantOf(prompts(w)[0]!),
      event_message_id: '903',
      guild_id: '900',
      what: 'roles'
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /Admin tools are off/)
  })
  test('a grant is tied to the MCP session that first uses it; another session cannot use it, and it expires after 10 minutes', async () => {
    const pins: string[] = []
    routes = (url, method) => {
      if (url.pathname.startsWith('/api/v1/channels/700/pins/')) {
        pins.push(`${method} ${url.pathname}`)
        return new Response(null, { status: 204 })
      }
      return null
    }
    const { worker: w, sockets, bearer } = await withOwner()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('911', '7', 'pin two messages') })
    await until(() => prompts(w).length === 1, 'the owner wake')
    const grant = grantOf(prompts(w)[0]!)
    const owners = await mcpSession(w, bearer)
    const later = await mcpSession(w, bearer)
    assert.notEqual(owners, later)
    const pin = (message: string, session: string) =>
      callTool(w, bearer, 'fluxer_pin', { grant, event_message_id: '911', channel_id: '700', message_id: message }, session)

    assert.equal((await pin('911', owners)).isError, false)
    // The same session may go on: an owner's "pin these two" needs more than one call.
    assert.equal((await pin('912', owners)).isError, false)
    const stolen = await pin('913', later)
    assert.equal(stolen.isError, true)
    assert.match(stolen.text, /another agent session/)
    const bare = await callTool(w, bearer, 'fluxer_pin', { grant, event_message_id: '911', channel_id: '700', message_id: '914' })
    assert.equal(bare.isError, true, 'a call with no session used a session-bound grant')
    assert.deepEqual(pins, ['PUT /api/v1/channels/700/pins/911', 'PUT /api/v1/channels/700/pins/912'])

    skew = 10 * 60 * 1000 + 1
    const late = await pin('915', owners)
    assert.equal(late.isError, true)
    assert.match(late.text, /expired/)
    assert.equal(pins.length, 2)
  })
})

describe('reset', () => {
  test('plugin.reset forgets the token, secrets, sign-ins, owners and settings, and says what it removed', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      secret: SECRET,
      config: { trigger: 'webhook', webhookUrl: WEBHOOK, ownerUsers: ['7'], dmAllowedUsers: ['7'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const setup = await setupSession(w)
    const bearer = await mcpBearer(w, setup)
    assert.equal((await callTool(w, bearer, 'fluxer_find', {})).status, 200)

    const reset = await post(w, '/setup', { session: setup, action: 'plugin.reset' })
    assert.equal(reset.status, 200)
    const removed = reset.json.removed as string[]
    for (const item of ['bot token', 'webhook signing secret', 'MCP sign-ins (1)', 'owners (1)']) {
      assert.ok(removed.includes(item), `reset did not list ${item}`)
    }
    assert.deepEqual(w.host.data().secrets, {})
    assert.equal('config' in w.host.data().storage, false)
    assert.equal((await callTool(w, bearer, 'fluxer_find', {})).status, 401, 'the old sign-in still works')
    const state = await w.request('state.get')
    assert.equal(state.connection.state, 'no-token')
    assert.deepEqual(state.config.ownerUsers, [])
    assert.equal(state.config.webhookUrl, '')
    assert.equal(state.mcp.listening, true)
    assert.equal(reset.text.includes(FAKE_TOKEN) || reset.text.includes(SECRET), false)
  })
})

describe('/setup and owners', () => {
  test('/setup config.save cannot add or remove owners or DM users; the panel can', async () => {
    const { worker: w } = await start({ config: { ownerUsers: ['7'], dmAllowedUsers: ['7', '8'] } })
    const setup = await setupSession(w)
    for (const input of [
      { ownerUsers: ['7', '66'] },
      { ownerUsers: ['66'] },
      { ownerUsers: [] },
      { dmAllowedUsers: ['7', '8', '66'] },
      { dmAllowedUsers: ['7'] },
      { dmAllowedUsers: [] }
    ]) {
      const refused = await post(w, '/setup', { session: setup, action: 'config.save', input })
      assert.equal(refused.status, 400, JSON.stringify(input))
      assert.match(String(refused.json.error), /cannot change (ownerUsers|dmAllowedUsers)/)
    }
    let config = (await w.request('state.get')).config
    assert.deepEqual([config.ownerUsers, config.dmAllowedUsers], [['7'], ['7', '8']])
    // Other settings still save when the two lists are left out.
    const other = await post(w, '/setup', { session: setup, action: 'config.save', input: { reactions: false } })
    assert.equal(other.status, 200)
    assert.equal((await w.request('state.get')).config.reactions, false)
    // The panel (Orca's own window) is not /setup: a person adds and removes there.
    await w.request('config.save', { ownerUsers: [], dmAllowedUsers: ['7', '9'] })
    config = (await w.request('state.get')).config
    assert.deepEqual([config.ownerUsers, config.dmAllowedUsers], [[], ['7', '9']])
  })

  test('R3-C: /setup config.save is refused whenever ownerUsers or dmAllowedUsers is present, even as numbers, duplicates or the current list', async () => {
    const { worker: w, sockets, requests } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', ownerUsers: ['7', '8'], dmAllowedUsers: ['7', '8'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const setup = await setupSession(w)
    for (const input of [
      { ownerUsers: [7, 8], dmAllowedUsers: [7, 8] },
      { ownerUsers: ['8', '8'] },
      { dmAllowedUsers: ['8', '8'] },
      { ownerUsers: ['7', '8'], dmAllowedUsers: ['7', '8'] },
      { ownerUsers: ['7', '8'], reactions: false }
    ]) {
      const refused = await post(w, '/setup', { session: setup, action: 'config.save', input })
      assert.equal(refused.status, 400, JSON.stringify(input))
      assert.match(String(refused.json.error), /cannot change (ownerUsers|dmAllowedUsers)/)
    }
    const config = (await w.request('state.get')).config
    assert.deepEqual([config.ownerUsers, config.dmAllowedUsers, config.reactions], [['7', '8'], ['7', '8'], true])
    const claim = await post(w, '/setup', { session: setup, action: 'owner.claim' })
    assert.equal(claim.status, 400)
    assert.equal((await w.request('state.get')).owner.claimPending, false)
    assert.equal(requests.filter((r) => r.url.includes('/users/@me/channels')).length, 0)
  })

  test('saved id lists drop duplicates', async () => {
    const { worker: w } = await start({ config: { ownerUsers: ['7'] } })
    await w.request('config.save', { ownerUsers: ['7', '7', '8'], dmAllowedUsers: ['9', '9'] })
    const config = (await w.request('state.get')).config
    assert.deepEqual([config.ownerUsers, config.dmAllowedUsers], [['7', '8'], ['9']])
  })

  test('R-C: with an owner in place, /setup owner.claim is refused, so a stranger cannot pair through it; the panel still can', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', ownerUsers: ['7'], dmAllowedUsers: ['7'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const setup = await setupSession(w)
    // The R-C chain: remove the owner over /setup, then claim; both steps are refused now.
    const removal = await post(w, '/setup', { session: setup, action: 'config.save', input: { ownerUsers: [] } })
    assert.equal(removal.status, 400)
    const claim = await post(w, '/setup', { session: setup, action: 'owner.claim' })
    assert.equal(claim.status, 400)
    assert.match(String(claim.json.error), /already has an owner.*Pair another owner/)
    assert.equal(claim.text.match(/[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}/), null, 'the refusal carries a code')
    assert.equal((await w.request('state.get')).owner.claimPending, false)
    // A stranger's DM with any code-shaped text is just a stranger's DM: no pairing, no wake.
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('951', '66', 'ABCD-EFGH') })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...mention, id: '952' } })
    await until(() => prompts(w).length === 1, 'the mention after the DM')
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['7'])
    assert.equal(prompts(w).some((prompt) => prompt.includes('"message_id": "951"')), false)
    // The panel, where a person is at the screen, may start another pairing.
    const panelClaim = await w.request('owner.claim')
    assert.match(panelClaim.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
  })

  test('a new owner pairing (from the panel) tells the existing owners by DM, without the code', async () => {
    const openedDms: string[] = []
    const sent: { channel: string; content: string }[] = []
    routes = (url, method, body) => {
      if (url.pathname === '/api/v1/users/@me/channels' && method === 'POST') {
        const recipient = (JSON.parse(body ?? '{}') as { recipient_id: string }).recipient_id
        openedDms.push(recipient)
        return Response.json({ id: `dm-${recipient}`, type: 1 })
      }
      if (/^\/api\/v1\/channels\/dm-\d+\/messages$/.test(url.pathname) && method === 'POST') {
        sent.push({ channel: url.pathname.split('/')[4]!, content: (JSON.parse(body ?? '{}') as { content: string }).content })
        return Response.json({ id: '1', channel_id: 'x', content: '' })
      }
      return null
    }
    const { worker: w, sockets, requests } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', ownerUsers: ['7', '8'], dmAllowedUsers: ['7', '8'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const { code } = await w.request('owner.claim')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dm('961', '9', code) })
    await until(() => reactions(requests).some((line) => line.includes('/961/reactions/✅')), 'the pairing')
    await until(() => sent.length === 2, 'the owner notices')
    assert.deepEqual(openedDms.sort(), ['7', '8'])
    for (const notice of sent) {
      assert.match(notice.content, /user9 \(id 9\) was just paired as an owner/)
      for (const form of [code, code.replace('-', ''), code.toLowerCase()]) {
        assert.equal(notice.content.includes(form), false, 'the notice carries the code')
      }
    }
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['7', '8', '9'])
  })
})

describe('setup code file', () => {
  test('/setup/code answers without the code; the code is in a 0600 file in a 0700 folder, used once, then deleted', async () => {
    const { worker: w } = await start()
    const made = await post(w, '/setup/code', {})
    assert.equal(made.status, 200)
    assert.deepEqual(Object.keys(made.json).sort(), ['expiresAt', 'file', 'ok'])
    assert.equal(made.json.file, join(setupDir, 'setup-code'))
    const file = join(setupDir, 'setup-code')
    const code = (await readFile(file, 'utf8')).trim()
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    assert.equal(made.text.includes(code) || made.text.includes(code.replace('-', '')), false)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(setupDir)).mode & 0o777, 0o700)

    const first = await post(w, '/setup', { code, action: 'state.get' })
    assert.equal(first.status, 200)
    const session = first.headers.get('fluxer-setup-session')
    assert.ok(session)
    await assert.rejects(stat(file))
    assert.equal((await post(w, '/setup', { code, action: 'state.get' })).status, 401, 'a used code works again')
    assert.equal((await post(w, '/setup', { session, action: 'state.get' })).status, 200)
    assert.equal((await post(w, '/setup', { session: 'made-up', action: 'state.get' })).status, 401)
  })

  test('an expired code is refused and its file deleted; so is a session left unused for 10 minutes', async () => {
    const { worker: w } = await start()
    const file = join(setupDir, 'setup-code')
    assert.equal((await post(w, '/setup/code', {})).status, 200)
    const code = (await readFile(file, 'utf8')).trim()
    // The expiry timer deletes the file on time…
    const expiry = scheduled.filter((timer) => timer.ms === 10 * 60 * 1000)
    assert.equal(expiry.length, 1)
    expiry[0]!.fn()
    for (let tries = 0; tries < 500 && (await stat(file).then(() => true, () => false)); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    await assert.rejects(stat(file))
    assert.equal((await post(w, '/setup', { code, action: 'state.get' })).status, 401)

    // …and a code past its time is refused even if the timer has not run.
    skew = 0
    const session = await setupSession(w)
    skew = 10 * 60 * 1000 + 1
    assert.equal((await post(w, '/setup', { session, action: 'state.get' })).status, 401)
  })

  test('deactivate and reset delete a waiting code file; a stale file from a crash is removed at start', async () => {
    const { worker: w } = await start()
    const file = join(setupDir, 'setup-code')
    assert.equal((await post(w, '/setup/code', {})).status, 200)
    await w.deactivate()
    mounted = null
    await assert.rejects(stat(file))

    await writeFile(file, 'STAL-ECOD\n', { mode: 0o600 })
    const again = await start({ keepSetupDir: true })
    await assert.rejects(stat(file))
    const session = await setupSession(again.worker)
    // A waiting code holds off a new one for a few seconds.
    assert.equal((await post(again.worker, '/setup/code', {})).status, 200)
    assert.equal((await post(again.worker, '/setup/code', {})).status, 429)
    skew = 6_000
    assert.equal((await post(again.worker, '/setup/code', {})).status, 200)
    assert.equal((await post(again.worker, '/setup', { session, action: 'plugin.reset' })).status, 200)
    await assert.rejects(stat(file))
  })
})

describe('owner code never reaches the agent', () => {
  async function waitingClaim() {
    const started = await start({ token: FAKE_TOKEN, config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: true } })
    await until(() => started.sockets.length === 1, 'the gateway socket')
    handshake(started.sockets[0]!)
    const { code } = await started.worker.request('owner.claim')
    return { ...started, code }
  }

  test('R-E1: the code with separators in a mention is held back and voids the code', async () => {
    const { worker: w, sockets, requests } = await waitingClaim()
    const halves: string[] = []
    // Each form hides the code behind other separators; each voids its own code.
    const forms = [(a: string, b: string) => `${a} ${b}`, (a: string, b: string) => `${a}_${b}`, (a: string, b: string) => `${a}.${b}`, (a: string, b: string) => `${a}\u200b${b}`, (a: string, b: string) => `see \`${a.split('').join(' ')}\` ${b} ok`]
    for (const [index, form] of forms.entries()) {
      const { code } = await w.request('owner.claim')
      const [a, b] = [code.slice(0, 4), code.slice(5)]
      halves.push(a, b)
      sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2 + index, d: { ...mention, id: `97${index}`, content: `<@100> ${form(a, b)}` } })
      await until(() => reactions(requests).some((line) => line.includes(`/97${index}/reactions/⚠️`)), `form ${index}`)
      assert.equal((await w.request('state.get')).owner.claimEnded, 'exposed')
    }
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 20, d: { ...mention, id: '979', content: '<@100> plain question' } })
    await until(() => prompts(w).length === 1, 'the plain mention')
    assert.match(prompts(w)[0]!, /"message_id": "979"/)
    const seen = prompts(w).join('\n')
    for (const half of halves) {
      assert.equal(seen.includes(half), false, 'half of the code reached the agent')
    }
  })

  test('R-E2: a reply to the bot or a post in a followed thread with the code pairs; it never reaches the agent', async () => {
    const { worker: w, sockets, requests, code } = await waitingClaim()
    const reply = {
      ...mention,
      id: '981',
      content: code,
      mentions: [],
      referenced_message: { id: '980', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'hi' }
    }
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: reply })
    await until(() => reactions(requests).some((line) => line.includes('/981/reactions/✅')), 'the pairing by reply')
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['1'])
    assert.equal(prompts(w).length, 0)

    // A followed thread: the bot follows a thread after a mention there.
    const { code: next } = await w.request('owner.claim')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...mention, id: '982', channel_id: '210', channel_type: 11, content: '<@100> start' } })
    await until(() => prompts(w).length === 1, 'the thread mention')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: { ...mention, id: '983', channel_id: '210', channel_type: 11, mentions: [], author: { id: '2', username: 'mehmet' }, content: `${next} please` } })
    await until(() => reactions(requests).some((line) => line.includes('/983/reactions/⚠️')), 'the void in the thread')
    assert.equal((await w.request('state.get')).owner.claimEnded, 'exposed')
    const { code: third } = await w.request('owner.claim')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 5, d: { ...mention, id: '984', channel_id: '210', channel_type: 11, mentions: [], author: { id: '2', username: 'mehmet' }, content: third } })
    await until(() => reactions(requests).some((line) => line.includes('/984/reactions/✅')), 'the pairing in the thread')
    assert.equal(prompts(w).length, 1)
    for (const form of [code, next, third]) {
      assert.equal(prompts(w).join('\n').includes(form.slice(0, 4)), false, 'the code reached the agent')
    }
  })

  test('R3-E: code-like words and ticket ids reach the agent with no reaction while a code waits', async () => {
    const { worker: w, sockets, requests } = await waitingClaim()
    const texts = ['<@100> please check the DATABASE', '<@100> look at TASK-2345', '<@100> KUBERNETES is down', '<@100> FEATURES list?', '<@100> one more']
    texts.forEach((t, i) =>
      sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2 + i, d: { ...mention, id: `88${i}`, author: { id: '2', username: 'mehmet' }, content: t } })
    )
    await until(() => prompts(w).length === 5, 'all five mentions')
    assert.equal(reactions(requests).some((line) => line.includes('⚠️')), false)
    assert.equal((await w.request('state.get')).owner.claimPending, true)
  })

  test('a wrong code sent alone is a wrong try; five of them void the code', async () => {
    const { worker: w, sockets, requests, code } = await waitingClaim()
    const wrong = code.startsWith('A') ? 'BBBB-CCCC' : 'AAAA-BBBB'
    for (let i = 0; i < 5; i += 1) {
      sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2 + i, d: { ...mention, id: `89${i}`, content: i === 4 ? `<@100> \`${wrong}\`` : `<@100> ${wrong}` } })
    }
    await until(() => w.logs.some((line) => line.includes('too many wrong codes')), 'the void')
    assert.equal(reactions(requests).filter((line) => line.includes('⚠️')).length, 5)
    assert.equal(prompts(w).length, 0)
  })

  test('a code in backticks is an exact match and pairs', async () => {
    const { worker: w, sockets, requests, code } = await waitingClaim()
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { ...mention, id: '991', content: `<@100> \`${code}\`` } })
    await until(() => reactions(requests).some((line) => line.includes('/991/reactions/✅')), 'the pairing')
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['1'])
    const { code: fenced } = await w.request('owner.claim')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: dm('992', '5', `\`\`\`${fenced.toLowerCase()}\`\`\``) })
    await until(() => reactions(requests).some((line) => line.includes('/992/reactions/✅')), 'the fenced pairing')
    assert.deepEqual((await w.request('state.get')).config.ownerUsers, ['1', '5'])
  })
})

describe('MCP sessions', () => {
  test('a session id the server never gave is refused with 404; a given one works', async () => {
    const { worker: w } = await start({ token: FAKE_TOKEN })
    const bearer = await mcpBearer(w)
    const made = await mcpSession(w, bearer)
    assert.equal((await callTool(w, bearer, 'fluxer_find', {}, made)).status, 200)
    const forged = await callTool(w, bearer, 'fluxer_find', {}, 'forged-session-id')
    assert.equal(forged.status, 404)
    assert.match(forged.text, /Unknown MCP session/)
    // No session id at all is still allowed (the caller is then its bearer token).
    assert.equal((await callTool(w, bearer, 'fluxer_find', {})).status, 200)
  })
})

describe('typing, choices and downloads', () => {
  const typingCalls = (requests: Request[]): number => requests.filter((request) => request.url.endsWith('/channels/200/typing')).length
  const firstTimer = (ms: number) => scheduled.find((timer) => timer.ms === ms)

  test('a wake shows typing, renews it every 8 s, and stops when the agent is done', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })
    await until(() => typingCalls(requests) === 1, 'the first typing call')
    const renew = firstTimer(8000)
    assert.ok(renew, 'typing renews itself')
    scheduled = scheduled.filter((timer) => timer !== renew)
    renew.fn()
    await until(() => typingCalls(requests) === 2, 'the renewed typing call')

    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'done',
      receivedAt: NOW,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: NOW }
    })
    await until(() => reactions(requests).some((line) => line.includes('✅')), 'the done reaction')
    assert.equal(firstTimer(8000), undefined, 'no typing timer is left')
    assert.equal(typingCalls(requests), 2)
  })

  test('a click on a choice wakes the agent with that option; a second click and the bot itself do not', async () => {
    const { worker: w, requests, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) =>
      method === 'POST' && url.pathname === '/api/v1/channels/200/messages'
        ? Response.json({ id: '700', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'Hangisi?' })
        : null
    const bearer = await mcpBearer(w)
    const posted = await callTool(w, bearer, 'fluxer_post', { channel_id: '200', content: 'Hangisi?', choices: ['Evet', 'Hayır'] })
    assert.equal(posted.isError, false)
    assert.deepEqual(reactions(requests), [
      'PUT /api/v1/channels/200/messages/700/reactions/1️⃣/@me',
      'PUT /api/v1/channels/200/messages/700/reactions/2️⃣/@me'
    ])

    const click = (userId: string, name: string, s: number) =>
      sockets[0]!.server({
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s,
        d: { channel_id: '200', message_id: '700', guild_id: '900', user_id: userId, emoji: { name } }
      })
    click('100', '1️⃣', 3)
    click('1', '🎉', 4)
    click('1', '2️⃣', 5)
    await until(() => prompts(w).length === 1, 'the choice wake')
    click('2', '1️⃣', 6)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(prompts(w).length, 1)
    assert.match(prompts(w)[0]!, /"kind": "choice"/)
    assert.match(prompts(w)[0]!, /"text": "Hayır"/)
    assert.match(prompts(w)[0]!, /"message_id": "700"/)
    assert.match(prompts(w)[0]!, /"id": "1"/)
  })

  test('a choice in a channel the bot is not allowed in does not wake the agent', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false, allowedChannels: ['200'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) =>
      method === 'POST' && url.pathname === '/api/v1/channels/300/messages'
        ? Response.json({ id: '710', channel_id: '300', author: { id: '100', username: 'orcabot' }, content: 'x' })
        : null
    const bearer = await mcpBearer(w)
    await callTool(w, bearer, 'fluxer_post', { channel_id: '300', content: 'x', choices: ['a'] })
    sockets[0]!.server({
      op: 0,
      t: 'MESSAGE_REACTION_ADD',
      s: 3,
      d: { channel_id: '300', message_id: '710', guild_id: '900', user_id: '1', emoji: { name: '1️⃣' } }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(prompts(w).length, 0)
  })

  test("an owner's click on a choice carries no admin grant, and the labels are in the message text", async () => {
    const { worker: w, requests, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false, ownerUsers: ['7'] }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) =>
      method === 'POST' && url.pathname === '/api/v1/channels/200/messages'
        ? Response.json({ id: '730', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'Renk?' })
        : null
    const bearer = await mcpBearer(w)
    await callTool(w, bearer, 'fluxer_post', { channel_id: '200', content: 'Renk?', choices: ['Delete channel 200', 'yeşil'] })

    sockets[0]!.server({
      op: 0,
      t: 'MESSAGE_REACTION_ADD',
      s: 3,
      d: { channel_id: '200', message_id: '730', guild_id: '900', user_id: '7', emoji: { name: '1️⃣' } }
    })
    await until(() => prompts(w).length === 1, 'the choice wake')
    assert.match(prompts(w)[0]!, /"kind": "choice"/)
    assert.equal(prompts(w)[0]!.includes(`"admin_grant":`), false)
    const removal = await callTool(w, bearer, 'fluxer_message_remove', { channel_id: '200', message_id: '400', grant: '', event_message_id: '730' })
    assert.equal(removal.isError, true)
    const sent = requests.find((request) => request.method === 'POST' && request.url.endsWith('/channels/200/messages'))!
    assert.equal((JSON.parse(sent.body!) as { content: string }).content, 'Renk?\n\n1️⃣ Delete channel 200\n2️⃣ yeşil')
  })

  test('fluxer_download saves the message attachments under the download folder', async () => {
    const { worker: w, sockets } = await start({ token: FAKE_TOKEN })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) => {
      if (method === 'GET' && url.pathname === '/api/v1/channels/200/messages/400') {
        return Response.json({
          id: '400',
          channel_id: '200',
          author: { id: '1', username: 'ayse' },
          content: 'bak',
          attachments: [{ id: '9', filename: '../evil.txt', url: 'https://cdn.example.test/a/evil.txt', size: 3 }]
        })
      }
      if (url.hostname === 'cdn.example.test') {
        return new Response('abc')
      }
      return null
    }
    const bearer = await mcpBearer(w)
    const result = await callTool(w, bearer, 'fluxer_download', { channel_id: '200', message_id: '400' })
    assert.equal(result.isError, false)
    const path = (JSON.parse(result.text) as { files: { path: string }[] }).files[0]!.path
    assert.equal(path.startsWith(join(setupDir, 'downloads', '400')), true)
    assert.equal(path.includes('..'), false)
    assert.equal(await readFile(path, 'utf8'), 'abc')
  })

  const attachmentRoutes = (files: { id: string; filename: string; size?: number; body: () => Response }[]) => {
    routes = (url, method) => {
      if (method === 'GET' && url.pathname === '/api/v1/channels/200/messages/400') {
        return Response.json({
          id: '400',
          channel_id: '200',
          author: { id: '1', username: 'ayse' },
          content: 'bak',
          attachments: files.map(({ id, filename, size }) => ({ id, filename, size, url: `https://cdn.example.test/${id}` }))
        })
      }
      return url.hostname === 'cdn.example.test' ? files.find((file) => url.pathname === `/${file.id}`)!.body() : null
    }
  }
  const download = async (w: TestWorker, bearer: string) =>
    callTool(w, bearer, 'fluxer_download', { channel_id: '200', message_id: '400' })

  test('two attachments of one name stay apart, can be sent back from the hidden folder, and reset removes them', async () => {
    const { worker: w, requests, sockets } = await start({ token: FAKE_TOKEN, downloads: '.orca/downloads' })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    attachmentRoutes([
      { id: '9', filename: 'image.png', body: () => new Response('first') },
      { id: '10', filename: 'image.png', body: () => new Response('second') }
    ])
    const bearer = await mcpBearer(w)
    assert.equal((await download(w, bearer)).isError, false)
    const again = await download(w, bearer)
    const paths = (JSON.parse(again.text) as { files: { path: string }[] }).files.map((file) => file.path)
    assert.equal(await readFile(paths[0]!, 'utf8'), 'first')
    assert.equal(await readFile(paths[1]!, 'utf8'), 'second')

    const sent = await callTool(w, bearer, 'fluxer_post', { channel_id: '200', files: [{ path: paths[0] }] })
    assert.equal(sent.text.includes('hidden'), false, sent.text)
    assert.ok(requests.some((request) => request.method === 'POST' && request.url.endsWith('/channels/200/messages')))

    const setup = await setupSession(w)
    const reset = await post(w, '/setup', { session: setup, action: 'plugin.reset' })
    assert.ok((reset.json.removed as string[]).includes('downloaded attachments'))
    await assert.rejects(stat(paths[0]!))
  })

  test('an attachment over 25 MB is refused from its size, its length header, or while it is read', async () => {
    const { worker: w, requests, sockets } = await start({ token: FAKE_TOKEN })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const bearer = await mcpBearer(w)
    let pulled = 0
    let cancelled = false
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            pulled += 1
            controller.enqueue(new Uint8Array(1024 * 1024))
          },
          cancel: () => void (cancelled = true)
        })
      )
    attachmentRoutes([{ id: '9', filename: 'big.bin', size: 26 * 1024 * 1024, body: endless }])
    assert.match((await download(w, bearer)).text, /larger than 25 MB/)
    assert.equal(requests.some((request) => request.url.includes('cdn.example.test')), false)
    attachmentRoutes([
      { id: '9', filename: 'big.bin', body: () => new Response('x', { headers: { 'content-length': String(26 * 1024 * 1024) } }) }
    ])
    assert.match((await download(w, bearer)).text, /larger than 25 MB/)
    attachmentRoutes([{ id: '9', filename: 'big.bin', body: endless }])
    assert.match((await download(w, bearer)).text, /larger than 25 MB/)
    assert.equal(cancelled, true)
    assert.ok(pulled < 40, `read ${pulled} MB`)
  })

  test('a refused choice reaction still returns the message ids, and the offer stands', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) => {
      if (url.pathname.includes('/reactions/')) return Response.json({ message: 'Missing Permissions' }, { status: 403 })
      return method === 'POST' && url.pathname === '/api/v1/channels/200/messages'
        ? Response.json({ id: '740', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'x' })
        : null
    }
    const bearer = await mcpBearer(w)
    const posted = await callTool(w, bearer, 'fluxer_post', { channel_id: '200', content: 'x', choices: ['a'] })
    assert.equal(posted.isError, false)
    const result = JSON.parse(posted.text) as { message_ids: string[]; warning: string }
    assert.deepEqual(result.message_ids, ['740'])
    assert.match(result.warning, /Do not send it again/)
    sockets[0]!.server({
      op: 0,
      t: 'MESSAGE_REACTION_ADD',
      s: 3,
      d: { channel_id: '200', message_id: '740', guild_id: '900', user_id: '1', emoji: { name: '1️⃣' } }
    })
    await until(() => prompts(w).length === 1, 'the choice wake')
  })

  test('a bot click wakes nobody while other bots are ignored', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) =>
      method === 'POST' && url.pathname === '/api/v1/channels/200/messages'
        ? Response.json({ id: '750', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'x' })
        : null
    const bearer = await mcpBearer(w)
    await callTool(w, bearer, 'fluxer_post', { channel_id: '200', content: 'x', choices: ['a'] })
    const click = (bot: boolean, userId: string) =>
      sockets[0]!.server({
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s: 3,
        d: { channel_id: '200', message_id: '750', guild_id: '900', user_id: userId, member: { user: { bot } }, emoji: { name: '1️⃣' } }
      })
    click(true, '55')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(prompts(w).length, 0)
    click(false, '1')
    await until(() => prompts(w).length === 1, 'the person\'s click')
  })

  test('two waits in one channel share one typing request; leaving the thread ends both', async () => {
    const { worker: w, requests, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    const inThread = { ...mention, channel_type: 11 }
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: inThread })
    await until(() => prompts(w).length === 1 && typingCalls(requests) === 1, 'the first wait')
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { ...inThread, id: '401' } })
    await until(() => prompts(w).length === 2, 'the second wait')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(typingCalls(requests), 1)
    assert.equal(scheduled.filter((timer) => timer.ms === 8000).length, 1)

    routes = (url) => (url.pathname.startsWith('/api/v1/channels/200/') ? new Response(null, { status: 204 }) : null)
    const bearer = await mcpBearer(w)
    assert.equal((await callTool(w, bearer, 'fluxer_leave_thread', { thread_id: '200' })).isError, false)
    assert.equal((await w.request('state.get')).pendingReplies, 0)
    assert.equal(scheduled.some((timer) => timer.ms === 8000), false)
    const notes = () => requests.filter((request) => request.method === 'POST' && request.url.endsWith('/channels/200/messages')).length
    assert.equal(notes(), 1)
    await callTool(w, bearer, 'fluxer_leave_thread', { thread_id: '200' })
    assert.equal(notes(), 1, 'a repeat writes no second note')
  })

  test('a message deleted while its wake is being delivered is not waited for', async () => {
    const { worker: w, requests, sockets } = await start({
      token: FAKE_TOKEN,
      config: { webhookUrl: WEBHOOK }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url) => {
      if (url.href !== WEBHOOK) return null
      // The delete arrives before the webhook answers.
      sockets[0]!.server({ op: 0, t: 'MESSAGE_DELETE', s: 3, d: { id: '400', channel_id: '200' } })
      return new Response(null, { status: 202 })
    }
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })
    await until(() => requests.some((request) => request.url === WEBHOOK), 'the delivery')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await w.request('state.get')).pendingReplies, 0)
    assert.equal(typingCalls(requests), 0)
    assert.equal(reactions(requests).length, 0)
  })

  test('a deleted message ends its wait: no more typing, no ✅, gone from the inbox; an edit does nothing', async () => {
    const { worker: w, requests, sockets } = await start({
      token: 'test-token',
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude' }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: mention })
    await until(() => typingCalls(requests) === 1, 'typing')
    assert.equal((await w.request('state.get')).pendingReplies, 1)

    sockets[0]!.server({ op: 0, t: 'MESSAGE_UPDATE', s: 3, d: { ...mention, content: '<@100> başka şey' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(prompts(w).length, 1)
    assert.equal((await w.request('state.get')).pendingReplies, 1)

    sockets[0]!.server({ op: 0, t: 'MESSAGE_DELETE', s: 4, d: { id: '400', channel_id: '200' } })
    await until(() => scheduled.every((timer) => timer.ms !== 8000), 'typing to stop')
    assert.equal((await w.request('state.get')).pendingReplies, 0)
    await w.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'done',
      receivedAt: NOW,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: NOW }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(reactions(requests).some((line) => line.includes('✅')), false)
  })

  test('a bulk delete drops the offered choices, so a later click wakes nobody', async () => {
    const { worker: w, sockets } = await start({
      token: FAKE_TOKEN,
      config: { trigger: 'agent', workspaceId: 'ws-1', agent: 'claude', reactions: false }
    })
    await until(() => sockets.length === 1, 'the gateway socket')
    handshake(sockets[0]!)
    routes = (url, method) =>
      method === 'POST' && url.pathname === '/api/v1/channels/200/messages'
        ? Response.json({ id: '720', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'x' })
        : null
    const bearer = await mcpBearer(w)
    await callTool(w, bearer, 'fluxer_post', { channel_id: '200', content: 'x', choices: ['a'] })
    sockets[0]!.server({ op: 0, t: 'MESSAGE_DELETE_BULK', s: 3, d: { ids: ['720', '721'], channel_id: '200' } })
    sockets[0]!.server({
      op: 0,
      t: 'MESSAGE_REACTION_ADD',
      s: 4,
      d: { channel_id: '200', message_id: '720', guild_id: '900', user_id: '1', emoji: { name: '1️⃣' } }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(prompts(w).length, 0)
  })
})

/** A fake Fluxer for access management, DMs and lookup: it records what the bot sends. */
function accessFluxer() {
  const sent: { id: string; channel: string; content: string }[] = []
  const opened: string[] = []
  const reacted: string[] = []
  const edited: string[] = []
  const users: Record<string, { username: string; global_name: string | null; bot?: boolean }> = {
    '7': { username: 'sahip', global_name: null },
    '41': { username: 'isik.s', global_name: 'IŞIK Şahin' },
    '42': { username: 'ilker', global_name: 'İlker' }
  }
  const user = (id: string) => ({ id, ...users[id] })
  routes = (url, method, body) => {
    const path = url.pathname.replace('/api/v1', '')
    if (method === 'POST' && path === '/users/@me/channels') {
      const { recipient_id } = JSON.parse(body!) as { recipient_id: string }
      opened.push(recipient_id)
      return Response.json({ id: recipient_id === '7' ? '700' : `70${recipient_id}`, type: 1 })
    }
    const posted = /^\/channels\/(\d+)\/messages$/.exec(path)
    if (method === 'POST' && posted) {
      const message = { id: String(5000 + sent.length), channel: posted[1]!, content: (JSON.parse(body!) as { content: string }).content }
      sent.push(message)
      return Response.json({ id: message.id, channel_id: message.channel, content: message.content, author: { id: '100' } })
    }
    if (method === 'PUT' && path.includes('/reactions/')) {
      reacted.push(decodeURIComponent(path))
      return new Response(null, { status: 204 })
    }
    const one = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path)
    if (one && (method === 'GET' || method === 'PATCH')) {
      if (method === 'PATCH') edited.push(one[1]!)
      return Response.json({ id: one[2], channel_id: one[1], content: 'old', author: { id: '100' } })
    }
    if (method !== 'GET') return null
    if (path === '/channels/700' || path === '/channels/7041') {
      return Response.json({ id: path.slice('/channels/'.length), type: 1, recipients: [user(path === '/channels/700' ? '7' : '41')] })
    }
    if (path === '/channels/300') return Response.json({ id: '300', type: 11, name: 'konu' })
    const single = /^\/users\/(\d+)$/.exec(path)
    if (single && users[single[1]!]) return Response.json(user(single[1]!))
    if (path === '/users/@me/guilds') return Response.json([{ id: '900', name: 'Ekip' }])
    // Like Fluxer, only the channels the bot can see; 299 is hidden from it.
    if (path === '/guilds/900/channels') {
      return Response.json([
        { id: '250', type: 4, name: 'İŞLER' },
        { id: '200', type: 0, name: 'ışık-odası', parent_id: '250' }
      ])
    }
    if (path === '/guilds/900/members') {
      return Response.json(['41', '42'].map((id) => ({ user: user(id), nick: null, roles: [] })))
    }
    if (path === '/channels/7099') {
      return Response.json({ id: '7099', type: 3, recipients: [user('41'), user('42')] })
    }
    if (path === '/channels/200') return Response.json({ id: '200', type: 0, name: 'ışık-odası' })
    return null
  }
  return { sent, opened, reacted, edited }
}

async function withAccess(config: Record<string, unknown> = {}, results: Record<string, unknown> = {}) {
  const fluxer = accessFluxer()
  const started = await start({
    token: FAKE_TOKEN,
    results,
    config: {
      trigger: 'agent',
      workspaceId: 'ws-1',
      agent: 'claude',
      reactions: false,
      ownerUsers: ['7'],
      dmAllowedUsers: ['41'],
      respondToDMs: true,
      ...config
    }
  })
  await until(() => started.sockets.length === 1, 'the gateway socket')
  handshake(started.sockets[0]!)
  const w = started.worker
  const bearer = await mcpBearer(w)
  const wake = config.respondToDMs === false ? { ...mention, id: '901', author: { id: '7', username: 'sahip' } } : dm('901', '7', 'change access')
  started.sockets[0]!.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: wake })
  await until(() => prompts(w).length === 1, 'the owner wake')
  const grant = /"admin_grant": "([^"]+)"/.exec(prompts(w)[0]!)![1]!
  const call = (name: string, args: Record<string, unknown>) => callTool(w, bearer, name, args)
  const set = (change: Record<string, unknown>) => call('fluxer_access_set', { grant, event_message_id: '901', ...change })
  const access = async () => JSON.parse((await call('fluxer_access_get', {})).text) as Record<string, unknown>
  let seq = 10
  const react = (messageId: string, userId: string, emoji = '✅', channel = '700') => {
    seq += 1
    started.sockets[0]!.server({
      op: 0,
      t: 'MESSAGE_REACTION_ADD',
      s: seq,
      d: { message_id: messageId, channel_id: channel, user_id: userId, emoji: { id: null, name: emoji } }
    })
  }
  return { ...started, ...fluxer, call, set, access, react, grant }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe('access settings from Fluxer', () => {
  test('reading needs no grant; changing without an owner grant does nothing', async () => {
    const t = await withAccess()
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])
    for (const grant of ['', 'made-up']) {
      const result = await t.call('fluxer_access_set', { grant, event_message_id: '901', add: { dmAllowedUsers: ['42'] } })
      assert.equal(result.isError, true)
    }
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])
    assert.equal(t.sent.length, 0)
  })

  test('narrowing applies at once, emptying the DM list included', async () => {
    const t = await withAccess()
    const result = await t.set({ add: { blockedUsers: ['42'] }, remove: { dmAllowedUsers: ['41'] }, onlyInThreads: true })
    assert.equal(result.isError, false, result.text)
    const now = await t.access()
    assert.deepEqual([now.blockedUsers, now.dmAllowedUsers, now.onlyInThreads], [['42'], [], true])
    assert.equal(t.sent.length, 0)
  })

  test("widening waits for the owner's own reaction, once, and wakes no agent", async () => {
    const t = await withAccess()
    const result = await t.set({ add: { dmAllowedUsers: ['42'] } })
    assert.equal(result.isError, false, result.text)
    assert.match(result.text, /waiting_for_owner/)
    const notice = t.sent[0]!
    assert.equal(notice.channel, '700')
    assert.match(notice.content, /dmAllowedUsers: add `İlker` \(username `ilker`, id 42\)/)
    assert.deepEqual(t.reacted.map((path) => path.split('/reactions/')[1]!.split('/')[0]), ['✅', '❌'])

    t.react(notice.id, '1')
    t.react(notice.id, '100')
    t.react(notice.id, '7', '👍')
    await settle()
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])
    assert.equal(t.sent.length, 1)

    t.react(notice.id, '7')
    await until(() => t.sent.length === 2, 'the outcome')
    assert.match(t.sent[1]!.content, /Applied: dmAllowedUsers/)
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41', '42'])

    // Single use: the same message cannot put the id back after it was removed.
    await t.set({ remove: { dmAllowedUsers: ['42'] } })
    t.react(notice.id, '7')
    await settle()
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])
    assert.equal(t.sent.length, 2)
    assert.equal(prompts(t.worker).length, 1)
  })

  test('an expired or rejected request changes nothing', async () => {
    const t = await withAccess()
    await t.set({ add: { dmAllowedUsers: ['42'] } })
    skew = 11 * 60 * 1000
    t.react(t.sent[0]!.id, '7')
    await until(() => t.sent.length === 2, 'the expiry notice')
    assert.match(t.sent[1]!.content, /expired/)
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])

    skew = 0
    await t.set({ add: { dmAllowedUsers: ['42'] } })
    const second = t.sent[2]!.id
    t.react(second, '7', '❌')
    await until(() => t.sent.length === 4, 'the cancel notice')
    assert.match(t.sent[3]!.content, /Cancelled/)
    t.react(second, '7')
    await settle()
    assert.deepEqual((await t.access()).dmAllowedUsers, ['41'])
  })

  test('removing the last id of an allowed list, or unblocking, needs approval', async () => {
    const t = await withAccess({ allowedUsers: ['41'], allowedChannels: ['200'], blockedUsers: ['42'] })
    for (const remove of [{ allowedUsers: ['41'] }, { allowedChannels: ['200'] }, { blockedUsers: ['42'] }]) {
      const result = await t.set({ remove })
      assert.match(result.text, /waiting_for_owner/, JSON.stringify(remove))
    }
    const now = await t.access()
    assert.deepEqual([now.allowedUsers, now.allowedChannels, now.blockedUsers], [['41'], ['200'], ['42']])
    assert.match(t.sent[0]!.content, /EVERYONE/)
    assert.match(t.sent[1]!.content, /EVERY channel/)
    // Only the newest request can still be approved.
    t.react(t.sent[0]!.id, '7')
    await settle()
    assert.deepEqual((await t.access()).allowedUsers, ['41'])
  })

  test('agent tools cannot touch a confirmation message', async () => {
    const t = await withAccess()
    await t.set({ add: { dmAllowedUsers: ['42'] } })
    const target = { channel_id: '700', message_id: t.sent[0]!.id }
    const attempts = [
      t.call('fluxer_edit', { ...target, content: 'harmless' }),
      t.call('fluxer_delete', target),
      t.call('fluxer_react', { ...target, emoji: '✅' }),
      t.call('fluxer_message_remove', { ...target, grant: t.grant, event_message_id: '901' })
    ]
    for (const result of await Promise.all(attempts)) {
      assert.equal(result.isError, true)
      assert.match(result.text, /access confirmation/)
    }
  })

  test('owners cannot be changed this way', async () => {
    const t = await withAccess()
    for (const change of [{ ownerUsers: ['1'] }, { add: { ownerUsers: ['1'] } }, { add: { blockedUsers: ['7'] } }]) {
      assert.equal((await t.set(change)).isError, true, JSON.stringify(change))
    }
    assert.deepEqual((await t.access()).ownerUsers, ['7'])
    assert.equal(t.sent.length, 0)
  })
})

describe('starting a DM', () => {
  test('fluxer_post opens a DM with a listed person or an owner, without a grant', async () => {
    const t = await withAccess()
    for (const userId of ['41', '7']) {
      const result = await t.call('fluxer_post', { user_id: userId, content: 'hello' })
      assert.equal(result.isError, false, result.text)
    }
    assert.deepEqual(t.sent.map((message) => message.channel), ['7041', '700'])
    assert.equal((await t.call('fluxer_post', { content: 'x' })).isError, true)
    assert.equal((await t.call('fluxer_post', { user_id: '41', channel_id: '200', content: 'x' })).isError, true)
  })

  test('someone unlisted or blocked is refused, by user_id and by a DM channel_id', async () => {
    const t = await withAccess({ dmAllowedUsers: ['41', '43'], blockedUsers: ['43'] })
    const unlisted = await t.call('fluxer_post', { user_id: '42', content: 'hi' })
    assert.match(unlisted.text, /fluxer_access_set|Fluxer panel/)
    assert.equal(unlisted.isError, true)
    const blocked = await t.call('fluxer_post', { user_id: '43', content: 'hi' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.text, /blocked/)
    // A group DM where one person is not on the list.
    const group = await t.call('fluxer_post', { channel_id: '7099', content: 'hi' })
    assert.equal(group.isError, true)
    assert.deepEqual(t.opened.filter((id) => id !== '7'), [])
    assert.equal(t.sent.length, 0)
  })

  test('with DMs off it still sends and says the answer will not wake the agent', async () => {
    const t = await withAccess({ respondToDMs: false })
    const result = await t.call('fluxer_post', { user_id: '41', content: 'hello' })
    assert.equal(result.isError, false, result.text)
    assert.match(result.text, /will not wake you/)
  })
})

describe('fluxer_lookup', () => {
  test('finds by name ignoring Turkish case and accents, only channels the bot can see', async () => {
    const t = await withAccess()
    const channels = JSON.parse((await t.call('fluxer_lookup', { query: 'ISIK', kind: 'channel' })).text)
    assert.deepEqual(channels.channels, [{ id: '200', name: 'ışık-odası', type: 'text', category: 'İŞLER', server: 'Ekip' }])
    const people = JSON.parse((await t.call('fluxer_lookup', { query: 'ilk', kind: 'user' })).text)
    assert.deepEqual(people.users, [{ id: '42', username: 'ilker', display_name: 'İlker', bot: false, can_dm: false }])
    const listed = JSON.parse((await t.call('fluxer_lookup', { query: 'sahin', kind: 'user' })).text)
    assert.equal(listed.users[0].can_dm, true)
    assert.equal((await t.call('fluxer_lookup', { query: 'i' })).isError, true)
  })
})

describe('changing what was already sent', () => {
  const edit = (channel: string) => ({ channel_id: channel, message_id: '400', content: 'new text' })

  test('fluxer_edit and fluxer_react follow the DM rule of a new message', async () => {
    const t = await withAccess({ dmAllowedUsers: ['41', '42'] })
    for (const channel of ['200', '700', '7041']) {
      const result = await t.call('fluxer_edit', edit(channel))
      assert.equal(result.isError, false, result.text)
    }
    assert.deepEqual(t.edited, ['200', '700', '7041'])

    // A group DM, everyone listed included.
    assert.match((await t.call('fluxer_edit', edit('7099'))).text, /group DM/)
    await t.set({ remove: { dmAllowedUsers: ['41'] } })
    assert.match((await t.call('fluxer_edit', edit('7041'))).text, /not on the DM list/)
    await t.set({ add: { blockedUsers: ['41'] } })
    assert.match((await t.call('fluxer_edit', edit('7041'))).text, /blocked/)
    const reaction = await t.call('fluxer_react', { channel_id: '7041', message_id: '400', emoji: '👍' })
    assert.equal(reaction.isError, true)
    assert.equal(t.edited.length, 3)
    assert.equal(t.reacted.length, 0)
    // Taking a reaction back sends nothing new.
    const removed = await t.call('fluxer_react', { channel_id: '7041', message_id: '400', emoji: '👍', remove: true })
    assert.equal(removed.isError, false, removed.text)
  })
})

describe('narrowing that would lock the owner out', () => {
  test('waits for the ✅ and says so', async () => {
    const t = await withAccess()
    const result = await t.set({ respondToDMs: false, add: { allowedChannels: ['999'] } })
    assert.match(result.text, /"locks_owner_out": true/)
    assert.deepEqual([(await t.access()).respondToDMs, (await t.access()).allowedChannels], [true, []])
    assert.match(t.sent[0]!.content, /YOU COULD NOT WAKE ME AT ALL/)
    t.react(t.sent[0]!.id, '7')
    await until(() => t.sent.length === 2, 'the outcome')
    assert.deepEqual([(await t.access()).respondToDMs, (await t.access()).allowedChannels], [false, ['999']])
  })

  test('counts threads only, and applies at once while a way is left', async () => {
    const t = await withAccess({ onlyInThreads: true })
    assert.match((await t.set({ respondToDMs: false, add: { allowedChannels: ['200'] } })).text, /waiting_for_owner/)
    const left = await t.set({ respondToDMs: false, add: { allowedChannels: ['200', '300'] } })
    assert.match(left.text, /"changed": true/)
    assert.deepEqual((await t.access()).allowedChannels, ['200', '300'])
  })
})

describe('a setting that cannot be stored', () => {
  test('stays as it was, and the owner is told the truth', async () => {
    let full = false
    const t = await withAccess({}, {
      'storage.set': (params: { key: string }) => {
        if (full && params.key === 'config') throw new Error('disk full')
        return { ok: true }
      }
    })
    await t.set({ add: { dmAllowedUsers: ['42'] } })
    full = true
    assert.equal((await t.set({ add: { blockedUsers: ['42'] } })).isError, true)
    t.react(t.sent[0]!.id, '7')
    await until(() => t.sent.length === 2, 'the outcome')
    assert.match(t.sent[1]!.content, /nothing changed/)
    const now = await t.access()
    assert.deepEqual([now.blockedUsers, now.dmAllowedUsers], [[], ['41']])
  })
})

describe('/setup while another change is being stored', () => {
  test('is checked against the settings it would write over', async () => {
    let gate: Promise<void> | null = null
    let held = 0
    const t = await withAccess(
      { blockedUsers: ['50'], allowedUsers: ['5', '6'], allowedRoles: ['8', '9'] },
      {
        'storage.set': async (params: { key: string }) => {
          if (gate && params.key === 'config') {
            held += 1
            await gate
          }
          return { ok: true }
        }
      }
    )
    const session = await setupSession(t.worker)
    // The address is read once: `post` asks the worker for it first, which would wait behind the held write.
    const url = `${new URL((await t.worker.request('state.get')).mcp.url).origin}/setup`
    const setup = async (input: Record<string, unknown>) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session, action: 'config.save', input })
      })
      return { status: response.status, json: (await response.json()) as Record<string, unknown> }
    }
    const cases: [string, Record<string, unknown>, Record<string, unknown>, unknown][] = [
      ['blockedUsers', { add: { blockedUsers: ['42'] } }, { blockedUsers: ['50', '60'] }, ['50', '42']],
      ['allowedUsers', { remove: { allowedUsers: ['6'] } }, { allowedUsers: ['5', '6'] }, ['5']],
      ['allowedRoles', { remove: { allowedRoles: ['9'] } }, { allowedRoles: ['8', '9'] }, ['8']],
      ['onlyInThreads', { onlyInThreads: true }, { onlyInThreads: false }, true]
    ]
    for (const [key, change, stale, kept] of cases) {
      let release = () => {}
      gate = new Promise((resolve) => (release = resolve))
      const before = held
      const narrowing = t.set(change)
      await until(() => held > before, 'the delayed write')
      const widening = setup(stale)
      await settle()
      release()
      gate = null
      assert.equal((await narrowing).isError, false)
      const refused = await widening
      assert.equal(refused.status, 400, key)
      assert.match(String(refused.json.error), new RegExp(`can only narrow ${key}`))
      assert.deepEqual((await t.access())[key], kept, key)
    }
    assert.equal((await setup({ blockedUsers: ['50', '42', '60'] })).status, 200)
    assert.deepEqual((await t.access()).blockedUsers, ['50', '42', '60'])
  })
})
