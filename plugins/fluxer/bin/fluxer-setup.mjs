#!/usr/bin/env node
// fluxer-setup: connects a Fluxer bot to an Orca bot through the Fluxer plugin in one command.
// It talks to the plugin's loopback setup endpoint (POST /setup) and to the `orca` CLI. It never
// prints, logs or passes on the command line the bot token, the webhook address, the signing
// secret or the setup code. No dependencies: Node 18 or newer.
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, connect as tcpConnect } from 'node:net'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const PLUGIN_PORT = 39271
const MCP_URL = `http://127.0.0.1:${PLUGIN_PORT}/mcp`
// The plugin's port on its own host, for the tunnel and for the Host header (tests point it elsewhere).
const REMOTE_PORT = Number(process.env.FLUXER_SETUP_REMOTE_PORT) || PLUGIN_PORT
const TOOL_NAME = 'fluxer'
const POLL_MS = Number(process.env.FLUXER_SETUP_POLL_MS) || 2000
// The plugin writes each setup code here (mode 0600), on the host it runs on.
const SETUP_CODE_FILE = '.orca/fluxer/setup-code'
/** How many owner codes one waiting run makes when a code is cancelled for showing up in a channel. */
const MAX_OWNER_CODES = 3
const EXPOSED_CODE = 'the code was cancelled because it appeared in a channel'
const ANOTHER_OWNER = 'To add another owner: open the Fluxer panel in Orca → Owner → "Pair another owner".'
const MANUAL_PROFILE = "Fluxer → User Settings → Developer → Applications → your bot's application → Bot profile"

const HELP = `fluxer-setup: connect a Fluxer bot to an Orca bot

Usage:
  fluxer-setup [install] --bot <Orca bot> [options]   set up, or finish a half-done setup
  fluxer-setup status    --bot <Orca bot> [options]   what is set up and what is missing
  fluxer-setup owner     --bot <Orca bot> [options]   pair the first owner (owner status: show owners)
  fluxer-setup access    --bot <Orca bot> [options]   who can wake the bot in channels (show, or narrow with the options below)
  fluxer-setup identity  --bot <Orca bot> [options]   apply the Orca bot's name and avatar again
  fluxer-setup reset     --bot <Orca bot> [options]   remove everything this setup added (run it before deleting the bot;
                                                      after that it still clears the plugin's own state)

Options:
  --environment <name>  the paired Orca server the plugin runs on (as for orca --environment)
  --ssh <host>          reach that server's plugin through an SSH tunnel (needed with --environment)
  --setup-url <url>     the plugin's setup address when it is not on 127.0.0.1:${PLUGIN_PORT}
  --server <url>        the Fluxer instance (default: keep the current one, first time https://fluxer.com)
  --plugin <key>        the plugin key, when more than one Fluxer plugin is installed
  --in-threads <on|off> access: wake only inside threads (off: anywhere the bot may listen)
  --users <ids|none>    access: only these users (and owners) may ask in channels
  --roles <ids|none>    access: only members with these role ids may ask in channels
  --block <ids>         access: add users who never wake the bot, in channels or DMs
                        (this command can only narrow these three; widening is done in the Fluxer panel in Orca)
  --no-wait             print the owner code and exit instead of waiting for the DM

Secrets are typed hidden, or read from FLUXER_BOT_TOKEN, FLUXER_WEBHOOK_URL and
FLUXER_WEBHOOK_SECRET. They go only to the plugin, which keeps them in the OS keyring.`

class SetupError extends Error {}

// ---- arguments ----

function parseArgs(argv) {
  const options = { words: [], wait: true }
  const takes = { '--bot': 'bot', '--environment': 'environment', '--ssh': 'ssh', '--setup-url': 'setupUrl', '--server': 'server', '--plugin': 'plugin', '--in-threads': 'inThreads', '--users': 'users', '--roles': 'roles', '--block': 'block' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    if (flag in takes) {
      const value = inline ?? argv[(index += 1)]
      if (value === undefined || value === '') throw new SetupError(`${flag} needs a value`)
      options[takes[flag]] = value
    } else if (flag === '--no-wait') {
      options.wait = false
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else if (flag.startsWith('-')) {
      throw new SetupError(`Unknown option ${flag}. See fluxer-setup --help`)
    } else {
      options.words.push(arg)
    }
  }
  return options
}

// ---- output ----

const out = (line = '') => process.stdout.write(`${line}\n`)
const step = (line) => out(`• ${line}`)
const done = (line) => out(`  ✓ ${line}`)
const warn = (line) => out(`  ! ${line}`)

// ---- processes ----

function run(command, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) =>
      reject(new SetupError(error.code === 'ENOENT' ? `${command} is not on PATH` : `${command} failed to start: ${error.message}`))
    )
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(input ?? '')
  })
}

function makeOrca(environment) {
  const scope = environment ? ['--environment', environment] : []
  return async function orca(args, { quiet = false } = {}) {
    const result = await run('orca', [...args, ...scope, '--json'])
    let parsed = null
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      // Not JSON; reported below.
    }
    if (parsed?.ok === true) {
      return parsed.result
    }
    if (quiet) {
      return null
    }
    const reason = parsed?.error?.message ?? (result.stderr.trim().split('\n').pop() || `exit ${result.code}`)
    throw new SetupError(`orca ${args.slice(0, 3).join(' ')}: ${reason}`)
  }
}

// ---- hidden and plain prompts ----

/**
 * Reads a secret from a terminal in raw mode. Only the label and the final newline are written:
 * no typed character, and no redraw of the line on backspace, Ctrl-U, Ctrl-L or a resize.
 * Backspace deletes a character, Ctrl-U the line, Ctrl-W a word; Ctrl-C stops the command.
 */
export function readHidden(input, output, label) {
  return new Promise((resolve, reject) => {
    let typed = ''
    /**
     * false, or where in an escape sequence the input is: 'start' right after ESC in the same read,
     * 'lone' when a read ended on ESC (the Esc key pressed on its own), 'ss3' or 'csi'.
     */
    let escape = false
    output.write(`${label}: `)
    const finish = (error) => {
      input.removeListener('data', onData)
      input.setRawMode(false)
      input.pause()
      output.write('\n')
      if (error) reject(error)
      else resolve(typed.trim())
    }
    const onData = (chunk) => {
      // A key sends its whole sequence in one read; ESC alone at the end of a read is the Esc key.
      if (escape === 'start') escape = 'lone'
      for (const char of String(chunk)) {
        if (escape !== false) {
          // Skip an escape sequence (arrow and function keys and the like): ESC O <one char> (SS3),
          // ESC [ … up to a final byte in 0x40–0x7e (CSI), or ESC and one other char in the same
          // read (Alt+key). A control char (Enter, Backspace, another ESC) ends the sequence and
          // counts as itself, and so does any char other than [ or O after a lone Esc key.
          const control = char < ' ' || char === '\u007f'
          if (control) escape = false
          else if (escape === 'start' || escape === 'lone') {
            const lone = escape === 'lone'
            escape = char === '[' ? 'csi' : char === 'O' ? 'ss3' : false
            if (escape !== false || !lone) continue
          } else {
            if (escape === 'ss3' || (char >= '\u0040' && char <= '\u007e')) escape = false
            continue
          }
        }
        if (char === '\r' || char === '\n') return finish()
        if (char === '\u0003') return finish(new SetupError('Stopped'))
        if (char === '\u0004') {
          if (typed === '') return finish()
          continue
        }
        if (char === '\u001b') escape = 'start'
        else if (char === '\u007f' || char === '\b') typed = Array.from(typed).slice(0, -1).join('')
        else if (char === '\u0015') typed = ''
        else if (char === '\u0017') typed = typed.replace(/\S*\s*$/, '')
        else if (char >= ' ') typed += char
      }
    }
    input.setRawMode(true)
    input.setEncoding('utf8')
    input.on('data', onData)
    input.resume()
  })
}

async function ask(label, { hidden = false, env } = {}) {
  if (env && process.env[env]) {
    return process.env[env].trim()
  }
  if (!process.stdin.isTTY) {
    throw new SetupError(`${label} is needed${env ? `: set ${env} or run this in a terminal` : '; run this in a terminal'}`)
  }
  if (hidden) {
    return readHidden(process.stdin, process.stdout, label)
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl.question(`${label}: `, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

// ---- the plugin's setup endpoint ----

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** The last lines of ssh's own message, on one line and short; ssh never prints a secret of ours. */
const sshMessage = (text) =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().split('\n').slice(-3).join(' / ').slice(0, 300)

/**
 * Opens an SSH tunnel to the plugin's loopback port on `host`. The tunnel's ssh makes its own
 * connection: next to an open ControlMaster (ControlMaster auto, as many ~/.ssh/config files have)
 * a plain `ssh -N -L` would only hand the forwarding to the master and exit 0 at once, leaving the
 * forwarding behind in the master and nothing for us to talk to.
 */
async function openTunnel(host) {
  const port = await freePort()
  const child = spawn(
    'ssh',
    ['-N', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes', '-L', `${port}:127.0.0.1:${REMOTE_PORT}`, host],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  )
  let failure = ''
  child.stderr.on('data', (chunk) => (failure += chunk))
  child.once('error', () => {})
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  for (let tries = 0; tries < 60; tries += 1) {
    const open = await new Promise((resolve) => {
      const socket = tcpConnect(port, '127.0.0.1')
      socket.once('connect', () => (socket.destroy(), resolve(true)))
      socket.once('error', () => resolve(false))
    })
    if (open) {
      return { url: `http://127.0.0.1:${port}`, close: () => child.kill() }
    }
    const ended = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 250))])
    if (ended) {
      const how = ended.signal ? `signal ${ended.signal}` : `exit ${ended.code}`
      const said = sshMessage(failure)
      throw new SetupError(`The SSH tunnel to ${host} ended early (${how})${said ? `: ${said}` : ''}`)
    }
  }
  child.kill()
  const said = sshMessage(failure)
  throw new SetupError(`The SSH tunnel to ${host} did not open in 15 seconds${said ? `: ${said}` : ''}`)
}

/** Reads the setup code file over SSH: the code travels on ssh's stdout, never in an argument. */
function readOverSsh(host) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [host, 'cat', SETUP_CODE_FILE], { stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    let failure = ''
    child.stdout.on('data', (chunk) => (text += chunk))
    child.stderr.on('data', (chunk) => (failure += chunk))
    child.once('error', reject)
    child.once('exit', (code) =>
      code === 0 ? resolve(text) : reject(new SetupError(`Could not read the setup code on ${host}: ${failure.trim().split('\n').pop() || `ssh exited ${code}`}`))
    )
  })
}

/**
 * POSTs JSON with node:http, so the Host header can be set. The plugin accepts only its own
 * loopback address as Host (DNS rebinding guard); through a tunnel the request must still say
 * 127.0.0.1:<the plugin's port>, not the tunnel's local port. fetch cannot set Host.
 */
function postJson(url, body, hostHeader) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body))
    const headers = { 'content-type': 'application/json', 'content-length': payload.length }
    if (hostHeader) headers.host = hostHeader
    const request = httpRequest(url, { method: 'POST', headers, timeout: 30_000 }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => (text += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text, session: response.headers['fluxer-setup-session'] ?? null }))
      response.on('error', reject)
    })
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', reject)
    request.end(payload)
  })
}

class Plugin {
  constructor(base, key, orca, ssh, hostHeader) {
    this.base = base.replace(/\/+$/, '')
    this.hostHeader = hostHeader ?? null
    this.key = key
    this.orca = orca
    this.ssh = ssh ?? null
    this.code = null
    this.session = null
  }

  async post(path, body) {
    let reply
    try {
      reply = await postJson(`${this.base}${path}`, body, this.hostHeader)
    } catch {
      throw new SetupError(
        `The Fluxer plugin does not answer at ${this.base}. Is it installed and enabled? For a plugin on another server pass --environment and --ssh.`
      )
    }
    let json = {}
    try {
      json = JSON.parse(reply.text)
    } catch {
      // Not JSON; the status says enough.
    }
    return { status: reply.status, json, session: reply.session }
  }

  /**
   * A setup code. The plugin writes it to ~/.orca/fluxer/setup-code (0600) on its host and never
   * sends it over HTTP; this reads the file, locally or over SSH for a remote plugin.
   */
  async newCode() {
    this.code = null
    this.session = null
    for (let tries = 0; tries < 10; tries += 1) {
      const made = await this.post('/setup/code', {})
      if (made.status === 200) {
        const text = this.ssh ? await readOverSsh(this.ssh) : await readFile(join(homedir(), SETUP_CODE_FILE), 'utf8')
        this.code = text.trim()
        return
      }
      if (made.status !== 429) {
        throw new SetupError(`The plugin refused a setup code: ${made.json.error ?? `HTTP ${made.status}`}`)
      }
      // Another code was made a moment ago (one every 5 seconds).
      await sleep(1000)
    }
    throw new SetupError('The plugin keeps refusing a new setup code; is another fluxer-setup running?')
  }

  /**
   * Runs a setup action. The code works once: its first use returns a setup session, which the
   * later calls send instead. When the session ends, a new code is made.
   */
  async send(action, input) {
    if (!this.session && !this.code) await this.newCode()
    const access = this.session ? { session: this.session } : { code: this.code }
    const answer = await this.post('/setup', { ...access, action, input })
    if (answer.session) {
      this.session = answer.session
      this.code = null
    }
    return answer
  }

  async call(action, input) {
    let answer = await this.send(action, input)
    if (answer.status === 401) {
      await this.newCode()
      answer = await this.send(action, input)
    }
    if (answer.status !== 200) {
      throw new SetupError(`${action}: ${answer.json.error ?? `HTTP ${answer.status}`}`)
    }
    return answer.json
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(read, ready, { tries = 30, ms = 500 } = {}) {
  let value = await read()
  for (let attempt = 0; attempt < tries && !ready(value); attempt += 1) {
    await sleep(ms)
    value = await read()
  }
  return value
}

// ---- context ----

async function context(options, { allowMissingBot = false } = {}) {
  if (!options.bot) {
    throw new SetupError('Name the Orca bot: --bot <name>. See fluxer-setup --help')
  }
  if (options.environment && !options.ssh && !options.setupUrl) {
    throw new SetupError(
      `The plugin runs on ${options.environment}; its setup address is that server's loopback. Pass --ssh <host> to tunnel to it, or run this command on that server.`
    )
  }
  const orca = makeOrca(options.environment)
  const listed = await orca(['plugin', 'list'])
  const fluxers = (listed?.plugins ?? []).filter((plugin) =>
    options.plugin ? plugin.pluginKey === options.plugin : /(^|\.)fluxer$/.test(plugin.pluginKey)
  )
  if (fluxers.length === 0) {
    throw new SetupError(
      'The Fluxer plugin is not installed on this Orca. Install it first: orca plugin catalog add barisdemirhan/orca-plugins, then orca plugin install barisdemirhan.fluxer'
    )
  }
  if (fluxers.length > 1) {
    throw new SetupError(`More than one Fluxer plugin: ${fluxers.map((plugin) => plugin.pluginKey).join(', ')}. Pick one with --plugin.`)
  }
  const plugin = fluxers[0]
  if (plugin.status === 'disabled') {
    throw new SetupError(`The Fluxer plugin is disabled. Enable it: orca plugin enable ${plugin.pluginKey}`)
  }
  const bots = (await orca(['bot', 'list']))?.bots ?? []
  const found = bots.find((entry) => entry.name?.toLowerCase() === options.bot.toLowerCase())
  if (!found && !allowMissingBot) {
    throw new SetupError(`No Orca bot named ${options.bot}. Bots here: ${bots.map((entry) => entry.name).join(', ') || 'none'}`)
  }
  // A bot that is gone (reset only) has a name and no id: the plugin's own state can still be cleared.
  const bot = found ?? { id: null, name: options.bot, gone: true }
  const tunnel = options.ssh && !options.setupUrl ? await openTunnel(options.ssh) : null
  const setup = new Plugin(options.setupUrl ?? tunnel?.url ?? `http://127.0.0.1:${PLUGIN_PORT}`, plugin.pluginKey, orca, options.ssh, tunnel ? `127.0.0.1:${REMOTE_PORT}` : null)
  return { orca, plugin, bot, setup, close: () => tunnel?.close() }
}

const automationName = (bot) => `Fluxer · ${bot.name}`

async function findAutomations(orca, bot) {
  const listed = await orca(['automations', 'list'])
  return (listed?.automations ?? []).filter((automation) => automation.name === automationName(bot) && automation.bot?.botId === bot.id)
}

/** The address an own-tool entry points at, in whichever field this Orca puts it. */
const toolUrl = (entry) => {
  const url = entry?.url ?? entry?.config?.url ?? entry?.detail
  return typeof url === 'string' ? url.trim() : null
}

async function ownTool(orca, bot) {
  const tools = await orca(['bot', 'tools', '--bot', bot.name])
  const entry = (tools?.own ?? []).find((tool) => tool.name === TOOL_NAME) ?? null
  const problem = tools?.problems?.[TOOL_NAME] ?? null
  return {
    entry,
    ours: entry !== null && toolUrl(entry) === MCP_URL,
    problem: problem ? String(typeof problem === 'string' ? problem : problem.message ?? 'needs a sign-in') : null
  }
}

// ---- install steps ----

async function stepConnection(ctx, options) {
  step('Fluxer connection')
  let state = await ctx.setup.call('state.get')
  if (state.secretsProtection === 'unavailable') {
    throw new SetupError('This Orca host has no OS keyring, so the plugin will not store a token. Set up a keyring (Secret Service on Linux) first.')
  }
  if (options.server && options.server.replace(/\/+$/, '') !== state.config.serverUrl) {
    state = await ctx.setup.call('config.save', { serverUrl: options.server })
    done(`server ${state.config.serverUrl}`)
  }
  const healthy = () => state.hasToken && state.connection.state !== 'failed'
  if (healthy()) {
    state = await waitFor(() => ctx.setup.call('state.get'), (s) => s.connection.state === 'ready' || s.connection.state === 'failed')
  }
  if (!healthy()) {
    if (state.hasToken) warn(state.connection.detail ?? 'the saved token does not work')
    out(`  The bot token is in Fluxer: User Settings → Applications → your application → Bot → token.`)
    const token = await ask('  Bot token (hidden)', { hidden: true, env: 'FLUXER_BOT_TOKEN' })
    if (!token) throw new SetupError('No token typed')
    await ctx.setup.call('token.set', { token })
    state = await waitFor(() => ctx.setup.call('state.get'), (s) => s.connection.state === 'ready' || s.connection.state === 'failed', { tries: 60 })
  }
  if (state.connection.state !== 'ready') {
    throw new SetupError(`Fluxer did not connect: ${state.connection.detail ?? state.connection.state}. Rerun to type another token.`)
  }
  done(`connected as ${state.connection.bot} on ${state.config.serverUrl}`)
  return state
}

async function stepWebhook(ctx, state) {
  step('Orca automation (webhook.call)')
  let automations = await findAutomations(ctx.orca, ctx.bot)
  if (automations.length === 0) {
    // Every wake in a new chat: an owner's admin grant must not stay in a chat that later wakes share.
    await ctx.orca(['automations', 'create', '--name', automationName(ctx.bot), '--bot', ctx.bot.name, '--on', 'webhook.call', '--runs-in', 'new', '--prompt', state.automationPrompt])
    automations = await findAutomations(ctx.orca, ctx.bot)
    done(`created "${automationName(ctx.bot)}"`)
  } else {
    done(`"${automationName(ctx.bot)}" is there`)
  }
  const wired = state.config.trigger === 'webhook' && state.config.webhookUrl !== '' && state.hasWebhookSecret
  if (wired) {
    done('the plugin already has its address and signing secret')
    return state
  }
  out(`  In Orca open Automations → "${automationName(ctx.bot)}" and copy its webhook address and signing secret.`)
  const webhookUrl = await ask('  Webhook address (hidden)', { hidden: true, env: 'FLUXER_WEBHOOK_URL' })
  const secret = await ask('  Signing secret whsec_… (hidden)', { hidden: true, env: 'FLUXER_WEBHOOK_SECRET' })
  await ctx.setup.call('config.save', { trigger: 'webhook', webhookUrl })
  state = await ctx.setup.call('webhookSecret.set', { secret })
  done('address and signing secret saved in the plugin')
  return state
}

/** Signs the bot's fluxer tool in: the plugin approves the page `orca bot tools connect` prints. */
async function signIn(ctx, options) {
  const scope = options.environment ? ['--environment', options.environment] : []
  const child = spawn('orca', ['bot', 'tools', 'connect', TOOL_NAME, '--bot', ctx.bot.name, ...scope], { stdio: ['pipe', 'pipe', 'pipe'] })
  let seen = ''
  const exited = new Promise((resolve) => child.once('close', resolve))
  const page = await new Promise((resolve) => {
    const look = (chunk) => {
      seen += chunk
      const match = /https?:\/\/[^\s"'<>]+\/oauth\/authorize\?[^\s"'<>]+/.exec(seen)
      if (match) resolve(match[0])
    }
    child.stdout.on('data', look)
    child.stderr.on('data', look)
    exited.then(() => resolve(null))
    setTimeout(() => resolve(null), 30_000).unref()
  })
  if (!page) {
    child.kill()
    throw new SetupError('orca bot tools connect printed no sign-in page')
  }
  const { redirect } = await ctx.setup.call('oauth.approve', { authorizationUrl: page })
  // A local Orca waits for the browser to land on its callback; a paired server waits for the pasted address.
  // The redirect is Orca's own callback (its registered redirect_uri), never the plugin's address, so it
  // needs no tunnel: a paired server gets it pasted, and its Orca reaches the plugin on its own loopback.
  if (!options.environment) {
    await fetch(redirect).catch(() => {})
  }
  child.stdin.end(`${redirect}\n`)
  let timer
  const code = await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), 60_000)))])
  clearTimeout(timer)
  if (code === 'timeout') {
    child.kill()
    throw new SetupError('orca bot tools connect did not finish the sign-in')
  }
  if (code !== 0) {
    throw new SetupError(`orca bot tools connect failed (exit ${code})`)
  }
}

async function stepTool(ctx, options) {
  step(`MCP tool "${TOOL_NAME}" for ${ctx.bot.name}`)
  let tool = await ownTool(ctx.orca, ctx.bot)
  if (!tool.entry) {
    await ctx.orca(['bot', 'tools', 'add', MCP_URL, '--name', TOOL_NAME, '--bot', ctx.bot.name])
    tool = await ownTool(ctx.orca, ctx.bot)
    done('added')
  }
  let state = await ctx.setup.call('state.get')
  if (state.mcp.clients > 0 && !tool.problem) {
    done('signed in')
    return state
  }
  await signIn(ctx, options)
  state = await ctx.setup.call('state.get')
  tool = await ownTool(ctx.orca, ctx.bot)
  if (state.mcp.clients === 0 || tool.problem) {
    throw new SetupError(`The sign-in did not stick: ${tool.problem ?? 'the plugin has no MCP sign-in'}`)
  }
  done('signed in, no paste needed')
  return state
}

async function stepIdentity(ctx) {
  step(`Name and avatar of ${ctx.bot.name}`)
  let state = await ctx.setup.call('state.get')
  if (state.config.orcaBot.toLowerCase() !== ctx.bot.name.toLowerCase()) {
    state = await ctx.setup.call('config.save', { orcaBot: ctx.bot.name })
  }
  await ctx.setup.call('identity.sync')
  state = await waitFor(() => ctx.setup.call('state.get'), (s) => s.identity.status !== 'syncing', { tries: 60 })
  reportIdentity(state.identity)
  return state
}

function reportIdentity(identity) {
  if (identity.status === 'off') {
    warn('identity sync is off (no Orca bot chosen)')
    return
  }
  if (identity.error) warn(identity.error)
  if (identity.guilds.length === 0) {
    warn('the bot is on no Fluxer server yet; it takes the name and avatar when it joins')
  }
  for (const guild of identity.guilds) {
    const line = `${guild.guildName}: name ${guild.nick}, avatar ${guild.avatar}`
    if (guild.nick === 'no-permission') warn(`${line} (give the bot's role CHANGE_NICKNAME)`)
    else if (guild.avatar === 'feature-off') warn(`${line} (per-server profiles are off on this instance)`)
    else if (guild.nick === 'error' || guild.avatar === 'error') warn(`${line}${guild.detail ? ` (${guild.detail})` : ''}`)
    else done(line)
  }
}

async function stepInvite(ctx) {
  step('Invite link')
  let state = await ctx.setup.call('state.get')
  if (!state.invite.url) {
    warn(state.invite.error ?? 'the application id is unknown')
    out('  The id is in Fluxer: User Settings → Applications → your application (Application ID).')
    const applicationId = await ask('  Application id', { env: 'FLUXER_APPLICATION_ID' })
    state = await ctx.setup.call('config.save', { applicationId })
  }
  out(`  ${state.invite.url}`)
  out(`  Open it and add the bot to your server (permissions ${state.invite.permissions}).`)
  return state
}

async function stepOwner(ctx, options) {
  step('Owner')
  let owner = await ctx.setup.call('owner.status')
  if (owner.users.length > 0) {
    // Setup pairs only the first owner; more come from the panel, where a person is at the screen.
    done(`owner ${owner.users.map((user) => user.name ?? user.id).join(', ')}`)
    out(`  ${ANOTHER_OWNER}`)
    return owner
  }
  // A code that showed up in a channel is cancelled by the plugin; a rerun says so and goes on
  // with a new code.
  if (owner.claimEnded === 'exposed') warn(EXPOSED_CODE)
  for (let round = 0; ; round += 1) {
    const claim = await ctx.setup.call('owner.claim')
    out(`  Owner code: ${claim.code} (valid 10 minutes, works once)`)
    out('  DM this code to the bot in Fluxer. Do not post it in a channel: a channel message with the code cancels it.')
    if (!options.wait) {
      out('  Rerun fluxer-setup after the DM to see the result.')
      return owner
    }
    out('  Waiting for the DM… (Ctrl-C stops waiting; rerun to finish later)')
    const before = owner.users.length
    for (;;) {
      await sleep(POLL_MS)
      owner = await ctx.setup.call('owner.status')
      if (owner.users.length > before) {
        done(`paired with ${owner.users.map((user) => user.name ?? user.id).join(', ')}`)
        return owner
      }
      if (!owner.claimPending) break
    }
    if (owner.claimEnded !== 'exposed' || round + 1 >= MAX_OWNER_CODES) {
      warn(
        owner.claimEnded === 'exposed'
          ? `${EXPOSED_CODE}; rerun for a new one`
          : 'the code expired or was used up by wrong tries; rerun for a new one'
      )
      return owner
    }
    warn(`${EXPOSED_CODE}; here is a new one, send it by DM only`)
  }
}

/** Saves the avatar to ~/Downloads under a name no file there has yet; never overwrites one. */
async function saveAvatar(ctx) {
  const avatar = await ctx.setup.call('identity.avatar')
  if (!avatar?.dataUri) return null
  const comma = avatar.dataUri.indexOf(',')
  const folder = join(homedir(), 'Downloads')
  await mkdir(folder, { recursive: true })
  const bytes = Buffer.from(avatar.dataUri.slice(comma + 1), 'base64')
  const extension = extname(avatar.fileName)
  const base = avatar.fileName.slice(0, avatar.fileName.length - extension.length)
  for (let copy = 0; copy < 100; copy += 1) {
    const file = join(folder, copy === 0 ? avatar.fileName : `${base}-${copy + 1}${extension}`)
    try {
      await writeFile(file, bytes, { flag: 'wx' })
      return file
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  return null
}

async function summary(ctx, options) {
  const state = await ctx.setup.call('state.get')
  const tool = await ownTool(ctx.orca, ctx.bot)
  const automations = await findAutomations(ctx.orca, ctx.bot)
  const mark = (ok) => (ok ? '✓' : '✗')
  const row = (ok, label, text) => out(`  ${mark(ok)} ${label.padEnd(12)} ${text}`)
  out('')
  out(`Fluxer setup for ${ctx.bot.name}${options.environment ? ` on ${options.environment}` : ''}`)
  row(state.connection.state === 'ready', 'Connection', state.connection.state === 'ready' ? `ready as ${state.connection.bot} (${state.config.serverUrl})` : state.connection.detail ?? state.connection.state)
  const wired = automations.length > 0 && state.config.trigger === 'webhook' && state.config.webhookUrl !== '' && state.hasWebhookSecret
  row(wired, 'Webhook', wired ? `"${automationName(ctx.bot)}", signed` : 'not wired; rerun fluxer-setup')
  const signed = Boolean(tool.entry) && !tool.problem && state.mcp.clients > 0
  row(signed, 'MCP sign-in', signed ? `"${TOOL_NAME}" tool signed in` : tool.problem ?? 'not signed in; rerun fluxer-setup')
  row(state.owner.users.length > 0, 'Owner', state.owner.users.length > 0 ? state.owner.users.map((user) => user.name ?? user.id).join(', ') : 'none yet: admin tools are off; run fluxer-setup owner')
  const guilds = state.identity.guilds
  const identityOk = state.identity.status === 'ok' && guilds.every((guild) => guild.nick !== 'no-permission' && guild.nick !== 'error' && guild.avatar !== 'error')
  row(identityOk, 'Identity', guilds.length ? guilds.map((guild) => `${guild.guildName}: name ${guild.nick}, avatar ${guild.avatar}`).join('; ') : state.identity.error ?? 'on no server yet')
  const missing = []
  if (guilds.some((guild) => guild.nick === 'no-permission')) missing.push('CHANGE_NICKNAME')
  row(missing.length === 0, 'Permissions', missing.length ? `missing ${missing.join(', ')}; reinvite with the link below or give the bot's role these` : 'nothing missing that the setup can see')
  if (guilds.some((guild) => guild.avatar === 'feature-off')) {
    out('  ! Per-server profiles are off on this Fluxer instance, so the avatar shows only on the global profile.')
  }
  if (state.invite.url) out(`    Invite       ${state.invite.url}`)
  const file = await saveAvatar(ctx).catch(() => null)
  out('')
  out(`Global profile, by hand: ${MANUAL_PROFILE}: set the name ${state.identity.targetName ?? ctx.bot.name}${file ? ` and upload ${file}` : ''}.`)
  return state
}

// ---- commands ----

async function install(ctx, options) {
  const state = await stepConnection(ctx, options)
  await stepWebhook(ctx, state)
  await stepTool(ctx, options)
  await stepIdentity(ctx)
  await stepInvite(ctx)
  await stepOwner(ctx, options)
  await summary(ctx, options)
}

async function reset(ctx, options) {
  const removed = []
  if (ctx.bot.gone) {
    // The automation and the "fluxer" tool belonged to the bot; without it they cannot be found by
    // its id, and nothing is guessed or deleted here. Only the plugin's own state is cleared.
    warn(`No Orca bot named ${ctx.bot.name} any more: its "fluxer" tool and sign-in went with it. Clearing only what the plugin keeps.`)
    const left = (await ctx.orca(['automations', 'list'], { quiet: true }))?.automations?.filter((automation) => automation.name === automationName(ctx.bot)) ?? []
    if (left.length > 0) {
      warn(`${left.length} automation named "${automationName(ctx.bot)}" is still in Orca; remove it by hand (Automations in Orca).`)
    }
  } else {
    for (const automation of await findAutomations(ctx.orca, ctx.bot)) {
      await ctx.orca(['automations', 'remove', automation.id])
      removed.push(`automation "${automation.name}"`)
    }
    const tool = await ownTool(ctx.orca, ctx.bot)
    if (tool.ours) {
      await ctx.orca(['bot', 'tools', 'rm', TOOL_NAME, '--bot', ctx.bot.name])
      removed.push(`${ctx.bot.name}'s "${TOOL_NAME}" tool and its sign-in`)
    } else if (tool.entry) {
      warn(`kept ${ctx.bot.name}'s "${TOOL_NAME}" tool: it points at ${toolUrl(tool.entry) ?? 'an unknown address'}, not this plugin (${MCP_URL})`)
    }
  }
  const report = await ctx.setup.call('plugin.reset')
  removed.push(...report.removed.map((item) => `plugin: ${item}`))
  out(`Removed for ${ctx.bot.name}${options.environment ? ` on ${options.environment}` : ''}:`)
  for (const item of removed) out(`  - ${item}`)
  out('')
  out(ctx.bot.gone ? 'Kept: the Fluxer application.' : 'Kept: the Orca bot and the Fluxer application.')
  if (!ctx.bot.gone) out(`  To delete the Orca bot: in Orca open ${ctx.bot.name} → Bot settings → Delete bot. Run reset first: it needs the bot to remove its automation and tool.`)
  out('  To delete the Fluxer application (and its token): Fluxer → User Settings → Applications → your application → Delete.')
  out('  The Fluxer plugin stays installed; remove it with: orca plugin uninstall ' + ctx.plugin.pluginKey)
}

function idsOption(name, value) {
  if (value === 'none') return []
  const list = value.split(/[\s,]+/).filter(Boolean)
  if (list.length === 0 || list.some((id) => !/^[0-9]{1,20}$/.test(id))) {
    throw new SetupError(`${name} takes Fluxer ids (digits, comma separated) or none`)
  }
  return list
}

async function access(ctx, options) {
  const patch = {}
  if (options.inThreads !== undefined) {
    if (!['on', 'off'].includes(options.inThreads)) throw new SetupError('--in-threads takes on or off')
    patch.onlyInThreads = options.inThreads === 'on'
  }
  if (options.users !== undefined) patch.allowedUsers = idsOption('--users', options.users)
  if (options.roles !== undefined) patch.allowedRoles = idsOption('--roles', options.roles)
  if (options.block !== undefined) patch.blockedUsers = idsOption('--block', options.block)
  let state = await ctx.setup.call('state.get')
  // An older plugin drops fields it does not know and still answers "saved".
  if (['onlyInThreads', 'allowedUsers', 'allowedRoles', 'blockedUsers'].some((key) => state.config[key] === undefined)) {
    throw new SetupError('The Fluxer plugin on this Orca is older than this command and has no access settings. Update the plugin, then run this again. Nothing was changed.')
  }
  // --block adds to the list; removing someone is the panel's job.
  if (patch.blockedUsers?.length) patch.blockedUsers = [...new Set([...state.config.blockedUsers, ...patch.blockedUsers])]
  if (Object.keys(patch).length > 0) {
    state = await ctx.setup.call('config.save', patch)
    done('saved')
  }
  const list = (ids) => (ids.length ? ids.join(', ') : 'none')
  const c = state.config
  out(`Wake only inside threads: ${c.onlyInThreads ? 'on' : 'off'}`)
  out(`Only these users (and owners) may ask: ${list(c.allowedUsers)}`)
  out(`Only these roles may ask: ${list(c.allowedRoles)}`)
  out(`Never answer: ${list(c.blockedUsers)}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    out(HELP)
    return
  }
  const [command = 'install', sub] = options.words
  if (!['install', 'status', 'owner', 'identity', 'access', 'reset'].includes(command)) {
    throw new SetupError(`Unknown command ${command}. See fluxer-setup --help`)
  }
  const ctx = await context(options, { allowMissingBot: command === 'reset' })
  try {
    if (command === 'install') await install(ctx, options)
    else if (command === 'status') await summary(ctx, options)
    else if (command === 'reset') await reset(ctx, options)
    else if (command === 'identity') await stepIdentity(ctx)
    else if (command === 'access') await access(ctx, options)
    else if (command === 'owner' && sub === 'status') {
      const owner = await ctx.setup.call('owner.status')
      out(owner.users.length ? `Owners: ${owner.users.map((user) => `${user.name ?? '?'} (${user.id})`).join(', ')}` : 'No owner yet: the admin tools are off.')
      if (owner.claimPending) out('A pairing code is waiting for a DM.')
      else if (owner.claimEnded === 'exposed') out(`The last code was cancelled because it appeared in a channel. Run fluxer-setup owner --bot <Orca bot> for a new one.`)
    } else if (command === 'owner') await stepOwner(ctx, options)
  } finally {
    ctx.close()
  }
}

// Run as a command; tests import this file for readHidden without running it.
const invoked = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (invoked) {
  main().catch((error) => {
    process.stderr.write(`fluxer-setup: ${error instanceof SetupError ? error.message : error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
