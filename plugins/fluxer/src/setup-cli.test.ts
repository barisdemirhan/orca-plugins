// End to end: bin/fluxer-setup.mjs against the real worker (fake Fluxer network, fake gateway) and a
// fake `orca` CLI on PATH. Nothing here reaches a real Orca or a real Fluxer server.
import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { SocketLike } from './fluxer/gateway'
import type { FetchLike } from './fluxer/instance'
import { BOT_PERMISSIONS } from './permissions'
import * as worker from './worker'
import { configureRuntime } from './worker'

const SERVER = 'https://chat.example.test'
const WEBHOOK = 'https://hooks.example.test/w/e2e-webhook-path'
const SECRET = `whsec_${Buffer.from('e2e-signing-secret-12345').toString('base64')}`
const TOKEN = 'e2e-bot-token-abcdef0123456789'
const SCRIPT = resolve('bin/fluxer-setup.mjs')

class FakeSocket implements SocketLike {
  sent: { op: number; d?: unknown }[] = []
  greeted = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { op: number; d?: unknown })
  }
  close(): void {}
  server(payload: { op: number; d?: unknown; s?: number; t?: string }): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
}

/** The fake `orca`: keeps its state in a JSON file and answers like `orca … --json`. */
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const crypto = require('node:crypto')
const file = process.env.FAKE_ORCA_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((arg) => arg !== '--json')
state.calls.push(args)
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1] }
const answer = (result) => { save(); process.stdout.write(JSON.stringify({ ok: true, result })); process.exit(0) }
const fail = (message) => { save(); process.stdout.write(JSON.stringify({ ok: false, error: { message } })); process.exit(1) }
const words = args.filter((arg, i) => !arg.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')))
const command = words.slice(0, 3).join(' ')
if (state.failOn && command.startsWith(state.failOn)) { state.failOn = null; fail('interrupted by the test') }
if (command === 'plugin list') answer({ plugins: [{ pluginKey: 'barisdemirhan.fluxer', status: 'idle' }] })
if (command === 'bot list') answer({ bots: [{ id: 'h-1', name: 'Hoshi' }, { id: 'o-1', name: 'Orb' }].filter((bot) => !(state.botGone && bot.name === 'Hoshi')) })
if (command === 'automations list') answer({ automations: state.botGone ? [] : state.automations })
if (command === 'automations create') {
  const automation = { id: 'auto-' + (state.automations.length + 1), name: flag('--name'), bot: { botId: 'h-1' }, on: flag('--on'), runsIn: flag('--runs-in'), prompt: flag('--prompt') }
  state.automations.push(automation)
  answer(automation)
}
if (command.startsWith('automations remove')) { state.automations = state.automations.filter((a) => a.id !== words[2]); answer({ ok: true }) }
if (command === 'bot tools add') { state.tools.push({ name: flag('--name'), url: words[3] }); answer({ ok: true }) }
if (command.startsWith('bot tools rm')) { state.tools = state.tools.filter((t) => t.name !== words[3]); state.signedIn = false; answer({ ok: true }) }
if (command === 'bot tools' ) {
  answer({ own: state.tools.map((t) => ({ name: t.name, detail: t.url })), problems: state.tools.length && !state.signedIn ? { fluxer: 'needs a sign-in' } : {} })
}
if (command.startsWith('bot tools connect')) {
  ;(async () => {
    const base = process.env.FAKE_ORCA_MCP
    const redirectUri = 'http://127.0.0.1:1/callback'
    const registered = await (await fetch(base + '/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'Orca' }) })).json()
    const verifier = crypto.randomBytes(32).toString('base64url')
    const page = new URL(base + '/oauth/authorize')
    page.search = new URLSearchParams({ response_type: 'code', client_id: registered.client_id, redirect_uri: redirectUri, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'st', resource: base + '/mcp' }).toString()
    process.stdout.write('Open this page to sign in:\\n' + page + '\\nPaste the address you landed on: ')
    let input = ''
    process.stdin.on('data', (chunk) => (input += chunk))
    process.stdin.on('end', async () => {
      const landed = new URL(input.trim())
      const token = await fetch(base + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: landed.searchParams.get('code'), code_verifier: verifier, client_id: registered.client_id, redirect_uri: redirectUri }) })
      state.signedIn = token.status === 200
      save()
      process.exit(state.signedIn ? 0 : 1)
    })
  })()
} else {
  fail('fake orca does not know: ' + command)
}
`

/**
 * The fake `ssh`. It reads the setup code with `cat <file>` against $HOME, like the real one on the
 * remote host. As a tunnel (-N -L) it behaves like the real one next to an open ControlMaster
 * (FAKE_SSH_MUX=1): unless the call opts out of the shared connection (ControlPath=none), it hands
 * the forwarding to the "master" and exits 0 about a second later, with nothing listening. Otherwise
 * it listens on the -L port and relays TCP to FAKE_SSH_TARGET_PORT, so the request's own Host header
 * reaches the plugin unchanged. FAKE_SSH_DIE="<code>:<message>" makes it fail at once.
 */
const FAKE_SSH = `#!/usr/bin/env node
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + '\\n')
if (args.includes('-N')) {
  if (process.env.FAKE_SSH_DIE) {
    const [code, ...message] = process.env.FAKE_SSH_DIE.split(':')
    process.stderr.write(message.join(':') + '\\n')
    process.exit(Number(code))
  }
  const own = args.includes('ControlPath=none') || (args.includes('-S') && args[args.indexOf('-S') + 1] === 'none')
  if (process.env.FAKE_SSH_MUX === '1' && !own) setTimeout(() => process.exit(0), 1000)
  else {
    const listen = Number(args[args.indexOf('-L') + 1].split(':')[0])
    net.createServer((client) => {
      const upstream = net.connect(Number(process.env.FAKE_SSH_TARGET_PORT), '127.0.0.1')
      client.pipe(upstream).pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    }).listen(listen, '127.0.0.1')
    process.on('SIGTERM', () => process.exit(0))
  }
} else {
  if (args[1] !== 'cat' || args.length !== 3) { process.stderr.write('fake ssh: only cat'); process.exit(2) }
  process.stdout.write(fs.readFileSync(path.join(process.env.HOME, args[2]), 'utf8'))
}
`

type Run = { code: number | null; stdout: string; stderr: string }

let mounted: TestWorker | null = null
let dir = ''
let ticker: ReturnType<typeof setInterval> | null = null

afterEach(async () => {
  if (ticker) clearInterval(ticker)
  ticker = null
  await mounted?.deactivate()
  mounted = null
  configureRuntime()
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ''
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7])

async function world() {
  dir = await mkdtemp(join(tmpdir(), 'fluxer-setup-e2e-'))
  const bin = join(dir, 'bin')
  const bots = join(dir, 'bots')
  const home = join(dir, 'home')
  await mkdir(bin)
  await mkdir(join(bots, 'hoshi'), { recursive: true })
  await mkdir(home)
  await writeFile(join(bots, 'hoshi', 'bot.json'), JSON.stringify({ id: 'h-1', name: 'Hoshi', avatar: 'upload:x' }))
  await writeFile(join(bots, 'hoshi', 'avatar.png'), PNG)
  await writeFile(join(bin, 'orca'), FAKE_ORCA)
  await chmod(join(bin, 'orca'), 0o755)
  await writeFile(join(bin, 'ssh'), FAKE_SSH)
  await chmod(join(bin, 'ssh'), 0o755)
  const sshLog = join(dir, 'ssh-calls.jsonl')
  await writeFile(sshLog, '')
  const stateFile = join(dir, 'orca-state.json')
  await writeFile(stateFile, JSON.stringify({ calls: [], automations: [], tools: [], signedIn: false, failOn: null }))

  const sockets: FakeSocket[] = []
  const webhookBodies: string[] = []
  const member = { nick: null as string | null, avatar: null as string | null }
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    if (!url.hostname.endsWith('.example.test')) throw new Error(`blocked request to ${url.hostname}`)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : undefined
    if (input === `${SERVER}/.well-known/fluxer`) {
      return Response.json({ endpoints: { api: `${SERVER}/api`, gateway: 'wss://gateway.example.test', webapp: SERVER } })
    }
    if (input === WEBHOOK) {
      webhookBodies.push(body ?? '')
      return new Response(null, { status: 202 })
    }
    const path = url.pathname
    if (path === '/api/v1/users/@me') {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization
      return auth === `Bot ${TOKEN}` ? Response.json({ id: '100', username: 'hoshi-bot', bot: true }) : Response.json({ message: 'no' }, { status: 401 })
    }
    if (path === '/api/v1/applications/@me') return Response.json({ id: '555000' })
    if (path === '/api/v1/users/@me/guilds') return Response.json([{ id: '900', name: 'Pars' }])
    if (path === '/api/v1/guilds/900/members/@me') {
      if (method === 'PATCH') {
        const sent = JSON.parse(body ?? '{}') as { nick?: string; avatar?: string }
        if (sent.nick) member.nick = sent.nick
        if (sent.avatar) member.avatar = 'hash'
      }
      return Response.json(member)
    }
    if (path.includes('/reactions/')) return new Response(null, { status: 204 })
    return Response.json({ message: 'not found' }, { status: 404 })
  }
  configureRuntime({
    port: 0,
    fetch,
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    random: () => 0.5,
    orcaBotsDir: bots,
    // The script runs with HOME=home, so it finds the code where the worker writes it.
    setupDir: join(home, '.orca', 'fluxer')
  })
  const host = mockHost({
    storage: {},
    secrets: {},
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'notifications.show': { ok: true }
    }
  })
  const w = await mountWorker(worker, { host })
  mounted = w
  // The gateway, which says hello to every new socket.
  ticker = setInterval(() => {
    for (const socket of sockets.filter((entry) => !entry.greeted)) {
      socket.greeted = true
      socket.server({ op: 10, d: { heartbeat_interval: 40_000 } })
      socket.server({ op: 0, t: 'READY', s: 1, d: { session_id: 's', user: { id: '100', username: 'hoshi-bot', bot: true } } })
    }
  }, 5)
  const base = new URL((await w.request('state.get')).mcp.url).origin
  const outputs: string[] = []

  /** Runs the setup command; `onOwnerCode` plays the person who DMs the code. */
  function setup(args: string[], env: Record<string, string> = {}, onOwnerCode?: (code: string, index: number) => void): Promise<Run> {
    return new Promise((resolveRun) => {
      // `--tunnel` leaves out --setup-url, so the script opens its own SSH tunnel to the plugin.
      const tunnel = args.includes('--tunnel')
      const given = args.filter((arg) => arg !== '--tunnel')
      const child = spawn(process.execPath, [SCRIPT, ...given, ...(tunnel ? [] : ['--setup-url', base])], {
        env: {
          FAKE_SSH_TARGET_PORT: new URL(base).port,
          FLUXER_SETUP_REMOTE_PORT: new URL(base).port,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          FAKE_ORCA_STATE: stateFile,
          FAKE_ORCA_MCP: base,
          FAKE_SSH_LOG: sshLog,
          FLUXER_SETUP_POLL_MS: '20',
          ...env
        },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      const seen = new Set<string>()
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        for (const [, code] of stdout.matchAll(/Owner code: (\S+)/g)) {
          if (code && onOwnerCode && !seen.has(code)) {
            seen.add(code)
            onOwnerCode(code, seen.size - 1)
          }
        }
      })
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.on('close', (code) => {
        outputs.push(stdout, stderr)
        resolveRun({ code, stdout, stderr })
      })
    })
  }
  const orcaState = async () =>
    JSON.parse(await readFile(stateFile, 'utf8')) as {
      calls: string[][]
      automations: { name: string; on: string; runsIn: string | null }[]
      tools: { name: string; url: string }[]
      signedIn: boolean
      failOn: string | null
    }
  const setOrca = async (patch: Record<string, unknown>) => writeFile(stateFile, JSON.stringify({ ...(await orcaState()), ...patch }))
  const dmFromOwner = (code: string) =>
    sockets.at(-1)!.server({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 2,
      d: { id: `9${Date.now() % 100000}`, channel_id: '700', guild_id: null, channel_type: 1, author: { id: '7', username: 'baris' }, content: code }
    })

  /**
   * No secret, setup code or webhook address in anything printed, logged, stored or passed to orca.
   * Setup codes travel only in /setup/code replies, so any code-shaped text other than an owner
   * code the command printed on purpose is a leak.
   */
  async function assertNoLeaks(): Promise<void> {
    const output = outputs.join('\n')
    const ownerCodes = new Set([...output.matchAll(/Owner code: (\S+)/g)].map((match) => match[1]))
    const sources: Record<string, string> = {
      'command output': output,
      'plugin log': w.logs.join('\n'),
      'orca arguments': JSON.stringify((await orcaState()).calls),
      'ssh arguments': await readFile(sshLog, 'utf8'),
      'agent prompts': webhookBodies.join('\n')
    }
    for (const [source, text] of Object.entries(sources)) {
      for (const value of [TOKEN, SECRET, SECRET.slice(6), WEBHOOK, 'e2e-webhook-path']) {
        assert.equal(text.includes(value), false, `${source} carries a secret value (${value.slice(0, 6)}…)`)
      }
      for (const [code] of text.matchAll(/\b[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}\b/g)) {
        const dashed = code.includes('-') ? code : `${code.slice(0, 4)}-${code.slice(4)}`
        assert.ok(ownerCodes.has(dashed), `${source} carries a setup code`)
      }
    }
    assert.equal(w.logs.some((line) => /setup code: /i.test(line)), false, 'the plugin log names a setup code')
    // The plugin's settings and its panel hold the webhook address (it is configuration the admin sees);
    // the token and the signing secret live only in the OS keyring.
    const settings = JSON.stringify(w.host.data().storage) + JSON.stringify(w.posts)
    for (const value of [TOKEN, SECRET, SECRET.slice(6)]) {
      assert.equal(settings.includes(value), false, 'a secret value is in the settings or the panel')
    }
  }

  const sshCalls = async () =>
    (await readFile(sshLog, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])

  /** A channel message from someone, not addressed to the bot. */
  const inChannel = (code: string) =>
    sockets.at(-1)!.server({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 2,
      d: { id: `8${Date.now() % 100000}`, channel_id: '200', guild_id: '900', channel_type: 0, author: { id: '7', username: 'baris' }, content: `here: ${code}` }
    })

  return { w, home, setup, orcaState, setOrca, dmFromOwner, inChannel, assertNoLeaks, webhookBodies, sshCalls, sockets }
}

const SECRETS = { FLUXER_BOT_TOKEN: TOKEN, FLUXER_WEBHOOK_URL: WEBHOOK, FLUXER_WEBHOOK_SECRET: SECRET }

describe('fluxer-setup end to end', () => {
  test('first install: token, automation, signed-in tool, identity, invite and owner in one run; a rerun changes nothing', async () => {
    const e2e = await world()
    let ownerCode = ''
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code) => {
      ownerCode = code
      e2e.dmFromOwner(code)
    })
    assert.equal(first.code, 0, first.stderr)
    assert.match(first.stdout, /✓ Connection\s+ready as hoshi-bot/)
    assert.match(first.stdout, /✓ Webhook\s+"Fluxer · Hoshi", signed/)
    assert.match(first.stdout, /✓ MCP sign-in\s+"fluxer" tool signed in/)
    assert.match(first.stdout, /✓ Owner\s+baris/)
    assert.match(first.stdout, /✓ Identity\s+Pars: name applied, avatar applied/)
    assert.ok(first.stdout.includes(`${SERVER}/oauth2/authorize?client_id=555000&scope=bot&permissions=${BOT_PERMISSIONS}`))
    assert.match(first.stdout, /Fluxer → User Settings → Developer → Applications → your bot's application → Bot profile/)
    const avatar = join(e2e.home, 'Downloads', 'Hoshi-fluxer-avatar.png')
    assert.deepEqual(await readFile(avatar), PNG)
    assert.ok(first.stdout.includes(avatar))

    const orca = await e2e.orcaState()
    assert.equal(orca.automations.length, 1)
    assert.equal(orca.automations[0]!.on, 'webhook.call')
    // Every wake gets a chat of its own, so an owner's admin grant never carries into a later wake.
    assert.equal(orca.automations[0]!.runsIn, 'new')
    assert.deepEqual(orca.tools, [{ name: 'fluxer', url: 'http://127.0.0.1:39271/mcp' }])
    assert.equal(orca.signedIn, true)
    const state = await e2e.w.request('state.get')
    assert.deepEqual(state.config.ownerUsers, ['7'])
    assert.equal(e2e.w.host.data().secrets.botToken, TOKEN)
    // The DM with the owner code went to pairing only, never to the agent.
    assert.equal(e2e.webhookBodies.some((body) => body.includes(ownerCode)), false)

    // Rerun with no secrets at hand: every step is already done, nothing is asked or created twice.
    const again = await e2e.setup(['--bot', 'Hoshi'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /"Fluxer · Hoshi" is there/)
    assert.match(again.stdout, /the plugin already has its address and signing secret/)
    assert.match(again.stdout, /✓ signed in/)
    assert.match(again.stdout, /✓ owner baris/)
    // With an owner in place, setup does not pair another one; it points at the panel instead.
    assert.equal(again.stdout.includes('Owner code:'), false)
    assert.match(again.stdout, /To add another owner: open the Fluxer panel in Orca → Owner → "Pair another owner"/)
    const owner = await e2e.setup(['owner', '--bot', 'Hoshi'])
    assert.equal(owner.code, 0, owner.stderr)
    assert.equal(owner.stdout.includes('Owner code:'), false)
    assert.match(owner.stdout, /Pair another owner/)
    assert.equal((await e2e.orcaState()).automations.length, 1)
    assert.equal((await e2e.orcaState()).calls.filter((call) => call.join(' ').startsWith('bot tools connect')).length, 1)
    await e2e.assertNoLeaks()
  })

  test('access --block adds to the blocked users instead of replacing them', async () => {
    const e2e = await world()
    for (const id of ['11', '12']) {
      const run = await e2e.setup(['access', '--bot', 'Hoshi', '--block', id])
      assert.equal(run.code, 0, run.stderr)
    }
    assert.deepEqual((await e2e.w.request('state.get')).config.blockedUsers, ['11', '12'])
  })

  test('interrupted, then rerun; reset removes it all; a reinstall after reset works', async () => {
    const e2e = await world()
    await e2e.setOrca({ failOn: 'bot tools connect' })
    const broken = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER, '--no-wait'], SECRETS)
    assert.equal(broken.code, 1)
    assert.match(broken.stderr, /fluxer-setup: .*interrupted by the test|connect/)

    // The rerun needs no secrets: the token and the webhook are kept, only the sign-in is left.
    const resumed = await e2e.setup(['--bot', 'Hoshi', '--no-wait'])
    assert.equal(resumed.code, 0, resumed.stderr)
    assert.match(resumed.stdout, /signed in, no paste needed/)
    assert.match(resumed.stdout, /Owner code: /)
    assert.match(resumed.stdout, /✗ Owner\s+none yet/)
    assert.equal((await e2e.orcaState()).automations.length, 1)

    const reset = await e2e.setup(['reset', '--bot', 'Hoshi'])
    assert.equal(reset.code, 0, reset.stderr)
    for (const line of ['automation "Fluxer · Hoshi"', `Hoshi's "fluxer" tool`, 'plugin: bot token', 'plugin: webhook signing secret', 'plugin: MCP sign-ins (1)', 'plugin: owner pairing code']) {
      assert.ok(reset.stdout.includes(line), `reset did not list ${line}`)
    }
    assert.match(reset.stdout, /Kept: the Orca bot and the Fluxer application/)
    const afterReset = await e2e.orcaState()
    assert.deepEqual(afterReset.automations, [])
    assert.deepEqual(afterReset.tools, [])
    assert.deepEqual(e2e.w.host.data().secrets, {})
    assert.equal((await e2e.w.request('state.get')).connection.state, 'no-token')

    const reinstall = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code) => e2e.dmFromOwner(code))
    assert.equal(reinstall.code, 0, reinstall.stderr)
    assert.match(reinstall.stdout, /✓ Owner\s+baris/)
    assert.equal((await e2e.orcaState()).automations.length, 1)
    assert.equal((await e2e.orcaState()).signedIn, true)
    await e2e.assertNoLeaks()
  })

  test('reset keeps a "fluxer" tool that points somewhere else; the avatar never overwrites a file in Downloads', async () => {
    const e2e = await world()
    const downloads = join(e2e.home, 'Downloads')
    await mkdir(downloads, { recursive: true })
    await writeFile(join(downloads, 'Hoshi-fluxer-avatar.png'), 'mine')
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER, '--no-wait'], SECRETS)
    assert.equal(first.code, 0, first.stderr)
    assert.equal(await readFile(join(downloads, 'Hoshi-fluxer-avatar.png'), 'utf8'), 'mine')
    assert.deepEqual(await readFile(join(downloads, 'Hoshi-fluxer-avatar-2.png')), PNG)
    assert.ok(first.stdout.includes(join(downloads, 'Hoshi-fluxer-avatar-2.png')))

    // Someone points Hoshi's "fluxer" tool at another server; reset must leave it alone.
    await e2e.setOrca({ tools: [{ name: 'fluxer', url: 'https://elsewhere.example.test/mcp' }] })
    const reset = await e2e.setup(['reset', '--bot', 'Hoshi'])
    assert.equal(reset.code, 0, reset.stderr)
    assert.deepEqual((await e2e.orcaState()).tools, [{ name: 'fluxer', url: 'https://elsewhere.example.test/mcp' }])
    assert.equal(reset.stdout.includes('"fluxer" tool and its sign-in'), false)
    assert.match(reset.stderr + reset.stdout, /kept Hoshi's "fluxer" tool: it points at https:\/\/elsewhere\.example\.test\/mcp/)
    assert.equal((await e2e.orcaState()).calls.some((call) => call.join(' ').startsWith('bot tools rm')), false)
    await e2e.assertNoLeaks()
  })

  test('reset, then setup: the start-over flow pairs a new owner after the old one is gone', async () => {
    const e2e = await world()
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code) => e2e.dmFromOwner(code))
    assert.equal(first.code, 0, first.stderr)
    assert.deepEqual((await e2e.w.request('state.get')).config.ownerUsers, ['7'])

    const reset = await e2e.setup(['reset', '--bot', 'Hoshi'])
    assert.equal(reset.code, 0, reset.stderr)
    assert.ok(reset.stdout.includes('plugin: owners (1)'))
    assert.deepEqual((await e2e.w.request('state.get')).config.ownerUsers, [])

    // A different person pairs on the fresh setup: after reset, setup may pair the first owner again.
    const again = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code) =>
      e2e.sockets.at(-1)!.server({
        op: 0,
        t: 'MESSAGE_CREATE',
        s: 3,
        d: { id: '9888', channel_id: '701', guild_id: null, channel_type: 1, author: { id: '8', username: 'ayse' }, content: code }
      })
    )
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /✓ Owner\s+ayse/)
    assert.deepEqual((await e2e.w.request('state.get')).config.ownerUsers, ['8'])
    await e2e.assertNoLeaks()
  })

  test('a code posted in a channel is cancelled: a waiting run says so and makes a new one; a rerun goes on with a new code', async () => {
    const e2e = await world()
    const codes: string[] = []
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code, index) => {
      codes.push(code)
      if (index === 0) e2e.inChannel(code)
      else e2e.dmFromOwner(code)
    })
    assert.equal(first.code, 0, first.stderr)
    assert.equal(codes.length, 2)
    assert.notEqual(codes[0], codes[1])
    assert.match(first.stdout, /! the code was cancelled because it appeared in a channel; here is a new one, send it by DM only/)
    assert.match(first.stdout, /✓ paired with baris/)
    assert.deepEqual((await e2e.w.request('state.get')).config.ownerUsers, ['7'])
    await e2e.assertNoLeaks()
  })

  test('without waiting: after a code is cancelled in a channel, a rerun says why and goes on with a new code', async () => {
    const e2e = await world()
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER, '--no-wait'], SECRETS)
    assert.equal(first.code, 0, first.stderr)
    const code = /Owner code: (\S+)/.exec(first.stdout)![1]!
    e2e.inChannel(code)
    for (let i = 0; (await e2e.w.request('state.get')).owner.claimEnded !== 'exposed'; i += 1) {
      assert.ok(i < 200, 'the code was not cancelled')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const status = await e2e.setup(['owner', 'status', '--bot', 'Hoshi'])
    assert.match(status.stdout, /The last code was cancelled because it appeared in a channel/)
    const again = await e2e.setup(['owner', '--bot', 'Hoshi'], {}, (next) => e2e.dmFromOwner(next))
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /! the code was cancelled because it appeared in a channel\n/)
    assert.match(again.stdout, /✓ paired with baris/)
    await e2e.assertNoLeaks()
  })

  test('a remote plugin: the setup code is read over ssh with cat, never in an argument or the output', async () => {
    const e2e = await world()
    const run = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER, '--environment', 'pd', '--ssh', 'pd-host', '--no-wait'], SECRETS)
    assert.equal(run.code, 0, run.stderr)
    const calls = await e2e.sshCalls()
    assert.ok(calls.length >= 1, 'the code was not read over ssh')
    for (const call of calls) {
      assert.deepEqual(call, ['pd-host', 'cat', '.orca/fluxer/setup-code'])
    }
    // Used once, the code file is gone: the session the first use returned carries the rest.
    await assert.rejects(readFile(join(e2e.home, '.orca', 'fluxer', 'setup-code')))
    // The orca CLI got the environment, and no argument anywhere holds a setup code.
    assert.ok((await e2e.orcaState()).calls.some((call) => call.includes('pd')))
    await e2e.assertNoLeaks()
  })

  test('a remote plugin through an SSH tunnel: with a ControlMaster open the tunnel gets its own connection, and the request carries the plugin\'s own Host', async () => {
    const e2e = await world()
    const run = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER, '--environment', 'pd', '--ssh', 'pd-host', '--tunnel', '--no-wait'], { ...SECRETS, FAKE_SSH_MUX: '1' })
    assert.equal(run.code, 0, run.stderr)
    const tunnels = (await e2e.sshCalls()).filter((call) => call.includes('-N'))
    assert.equal(tunnels.length, 1)
    assert.ok(tunnels[0]!.includes('ControlMaster=no') && tunnels[0]!.includes('ControlPath=none'), 'the tunnel shares the ControlMaster')
    // The sign-in works through the tunnel as well, and nothing leaks.
    assert.equal((await e2e.orcaState()).signedIn, true)
    await e2e.assertNoLeaks()
  })

  test('a tunnel ssh that ends early is reported with its exit code and its message', async () => {
    const e2e = await world()
    const run = await e2e.setup(['--bot', 'Hoshi', '--environment', 'pd', '--ssh', 'pd-host', '--tunnel', 'status'], { FAKE_SSH_DIE: '3:Permission denied (publickey).' })
    assert.equal(run.code, 1)
    assert.match(run.stderr, /The SSH tunnel to pd-host ended early \(exit 3\): Permission denied \(publickey\)\./)
  })

  test('reset still works after the Orca bot is deleted: the plugin forgets its own state and says what it could not reach', async () => {
    const e2e = await world()
    const first = await e2e.setup(['--bot', 'Hoshi', '--server', SERVER], SECRETS, (code) => e2e.dmFromOwner(code))
    assert.equal(first.code, 0, first.stderr)
    assert.deepEqual((await e2e.w.request('state.get')).config.ownerUsers, ['7'])
    await e2e.setOrca({ botGone: true })

    // Other commands still refuse a bot that is gone.
    const status = await e2e.setup(['status', '--bot', 'Hoshi'])
    assert.equal(status.code, 1)
    assert.match(status.stderr, /No Orca bot named Hoshi/)

    const reset = await e2e.setup(['reset', '--bot', 'Hoshi'])
    assert.equal(reset.code, 0, reset.stderr)
    assert.match(reset.stdout + reset.stderr, /No Orca bot named Hoshi any more/)
    assert.ok(reset.stdout.includes('plugin: bot token'))
    assert.ok(reset.stdout.includes('plugin: owners (1)'))
    const state = await e2e.w.request('state.get')
    assert.equal(state.hasToken, false)
    assert.equal(state.hasWebhookSecret, false)
    assert.deepEqual(state.config.ownerUsers, [])
    assert.equal(state.mcp.clients, 0)
    // It looked for nothing on the bot and removed nothing from Orca.
    const calls = (await e2e.orcaState()).calls.map((call) => call.join(' '))
    assert.equal(calls.some((call) => call.startsWith('bot tools rm') || call.startsWith('automations remove')), false)
    await e2e.assertNoLeaks()
  })

  test('refuses to guess the setup address of a plugin on another server', async () => {
    const run = await new Promise<Run>((resolveRun) => {
      const child = spawn(process.execPath, [SCRIPT, '--bot', 'Hoshi', '--environment', 'pd'], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.on('close', (code) => resolveRun({ code, stdout: '', stderr }))
    })
    assert.equal(run.code, 1)
    assert.match(run.stderr, /Pass --ssh <host>/)
  })
})
