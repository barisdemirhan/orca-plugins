// The plugin's worker: keeps the Fluxer gateway connection, wakes an agent for mentions, DMs,
// replies and followed threads, and serves the Fluxer MCP tools on 127.0.0.1.
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { accessOf, dmRefusal, widenedSettings, type AccessSettings } from './access'
import { AccessRequests, StaleAccess } from './access-requests'
import { classifyMessage, mayAsk, RecentIds, stripMention, type FilterConfig, type Wake } from './filter'
import { FluxerGateway, realTimers, type GatewayState, type SocketFactory, type SocketLike, type Timers } from './fluxer/gateway'
import {
  DEFAULT_SERVER_URL,
  discoverInstance,
  normalizeServerUrl,
  type FetchLike,
  type InstanceEndpoints
} from './fluxer/instance'
import { realClock, SlidingWindow, type Clock } from './fluxer/rate-limit'
import { FluxerHttpError, FluxerRest } from './fluxer/rest'
import { emptyIdentity, manualStep, readOrcaBot, syncGuilds, type AppliedMap, type OrcaBotIdentity } from './identity'
import { ChannelType,
  isDirectChannel,
  isThreadChannel,
  type FluxerChannel,
  type FluxerUser,
  type MessageCreateEvent,
  type ReactionEvent
} from './fluxer/types'
import { emptyOAuthState, OAuthServer, safeEqual, type HttpAnswer, type OAuthState } from './mcp/oauth'
import { McpHttpServer, type McpTool } from './mcp/server'
import { createAdminTools } from './mcp/admin'
import { guardTools } from './mcp/guards'
import { createLookupTool } from './mcp/lookup'
import { CHOICE_EMOJIS, createTools, isAllowedUploadPath, MAX_FILE_BYTES } from './mcp/tools'
import { BOT_PERMISSIONS, inviteUrl } from './permissions'
import type {
  ConnectionState,
  FluxerConfig,
  FluxerState,
  IdentityAvatar,
  IdentityState,
  InviteState,
  LastWake,
  OwnerClaim,
  OwnerClaimEnd,
  OwnerState,
  ResetReport,
  SetupAction,
  WorkspaceChoice
} from './protocol'
import {
  agentPrompt,
  deliverWebhook,
  isValidWebhookUrl,
  REPLY_INSTRUCTIONS,
  wakeEvent,
  type WakeEvent
} from './triggers'

/** The manifest's `contributes.mcpServers` URL names this port; change both together. */
export const MCP_PORT = 39271
const VERSION = '0.5.0'
const OFFICIAL_ENDPOINTS: InstanceEndpoints = {
  api: 'https://fluxer.com/api',
  gateway: 'wss://gateway.fluxer.com'
}
const WAKES_PER_MINUTE = 30
const INBOX_SIZE = 50
const MAX_PENDING = 200
const PENDING_TTL_MS = 6 * 60 * 60 * 1000
const MAX_FOLLOWED = 200
const MAX_CHANNEL_TYPES = 5000
const PAIRING_TTL_MS = 10 * 60 * 1000
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const SETUP_TTL_MS = 10 * 60 * 1000
const SETUP_CODE_COOLDOWN_MS = 5_000
const SETUP_CODE_FILE = 'setup-code'
const MAX_SETUP_FAILURES = 5
const RETRY_MS = 30_000
const IDENTITY_POLL_MS = 60_000
const IDENTITY_MAX_RETRIES = 3
const OWNER_CLAIM_TTL_MS = 10 * 60 * 1000
const MAX_OWNER_CLAIM_FAILURES = 5
/** How long an owner's wake may use the admin tools. */
const GRANT_TTL_MS = 10 * 60 * 1000
const MAX_GRANTS = 100
/** The owner code alone in a DM, or after the bot's mention: `ABCD-EFGH` or `ABCDEFGH`. */
const OWNER_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$/
/** The typing indicator lasts ~10 s on Fluxer; it is renewed this often while an agent works. */
const TYPING_INTERVAL_MS = 8_000
const TYPING_MAX_MS = 10 * 60 * 1000
const CHOICE_TTL_MS = 60 * 60 * 1000
const MAX_CHOICES_TRACKED = 100
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
const EYES = '👀'
const DONE = '✅'
const FAILED = '⚠️'
const FAILURE_NOTICE = 'The agent stopped before it could answer this message. Ask again to retry.'

const KEY = {
  config: 'config',
  oauth: 'oauth',
  followed: 'followedThreads',
  token: 'botToken',
  webhookSecret: 'webhookSecret',
  identity: 'identity',
  ownerNames: 'ownerNames'
} as const

export const DEFAULT_CONFIG: FluxerConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  trigger: 'webhook',
  webhookUrl: '',
  workspaceId: '',
  agent: 'claude',
  extraInstructions: '',
  respondToDMs: true,
  ignoreBots: true,
  allowedChannels: [],
  dmAllowedUsers: [],
  onlyInThreads: false,
  allowedUsers: [],
  allowedRoles: [],
  blockedUsers: [],
  ownerUsers: [],
  applicationId: '',
  reactions: true,
  orcaBot: '',
  avatarPath: ''
}

export type Runtime = {
  fetch: FetchLike
  createSocket: SocketFactory
  port: number
  timers: Timers
  clock: Clock
  random: () => number
  readUpload: (path: string) => Promise<Uint8Array>
  /** Fetches a Fluxer attachment and saves it; returns the path. */
  saveDownload: (messageId: string, attachmentId: string, filename: string, data: Uint8Array) => Promise<string>
  /** Where downloads go. */
  downloadDir: string
  /** Where the Orca bots of this host live (`~/.orca/bots`). */
  orcaBotsDir: string
  /**
   * Where the setup code is written (`~/.orca/fluxer`, mode 0700): readable only by the OS user
   * Orca runs as, unlike the /setup/code reply, which any local process could ask for.
   */
  setupDir: string
}

async function readUpload(path: string): Promise<Uint8Array> {
  const real = await realpath(path)
  // Downloads sit in a hidden folder, and the bot may send back what it downloaded.
  const downloads = await realpath(runtime.downloadDir).catch(() => null)
  if (!isAllowedUploadPath(real) && !(downloads && isInside(real, downloads))) {
    throw new Error(`Refusing ${path}: it resolves into a hidden folder`)
  }
  const info = await stat(real)
  if (!info.isFile() || info.size > MAX_FILE_BYTES) {
    throw new Error(`${path} is not a file of at most 10 MB`)
  }
  return readFile(real)
}

/** True when `path` is a file under `dir` with no hidden or `..` segment below it. */
function isInside(path: string, dir: string): boolean {
  return path.startsWith(dir + sep) && path.slice(dir.length + 1).split(/[\\/]+/).every((part) => !part.startsWith('.'))
}

/** The body, read up to `max` bytes; null when it is longer, without holding the rest in memory. */
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = []
  let total = 0
  if (response.body) {
    // Leaving the loop early cancels the stream.
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength
      if (total > max) return null
      chunks.push(chunk)
    }
  }
  return Buffer.concat(chunks)
}

function defaultRuntime(): Runtime {
  return {
    fetch: (input, init) => fetch(input, init),
    createSocket: (url) => {
      const WebSocketCtor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket
      if (!WebSocketCtor) {
        throw new Error('This Orca has no WebSocket in plugin workers (needs Node 22 or later)')
      }
      return new WebSocketCtor(url) as SocketLike
    },
    port: MCP_PORT,
    timers: realTimers,
    clock: realClock,
    random: Math.random,
    readUpload,
    // Under the user's own folder: a shared /tmp would let other local users plant files or links.
    downloadDir: join(homedir(), '.orca', 'fluxer', 'downloads'),
    saveDownload: async (messageId, attachmentId, filename, data) => {
      const dir = join(runtime.downloadDir, messageId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(runtime.downloadDir, 0o700)
      // The attachment id keeps two files of one name apart.
      const path = join(dir, `${attachmentId}-${filename}`)
      await rm(path, { force: true })
      await writeFile(path, data, { mode: 0o600, flag: 'wx' })
      return path
    },
    orcaBotsDir: join(homedir(), '.orca', 'bots'),
    setupDir: join(homedir(), '.orca', 'fluxer')
  }
}

let runtime = defaultRuntime()

/** Tests swap the network, timers and port; `undefined` restores the defaults. */
export function configureRuntime(overrides?: Partial<Runtime>): void {
  runtime = { ...defaultRuntime(), ...overrides }
}

function hostCode(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export function sanitizeConfig(raw: unknown): FluxerConfig {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const text = (key: keyof FluxerConfig, max: number): string =>
    typeof input[key] === 'string' ? (input[key] as string).slice(0, max) : (DEFAULT_CONFIG[key] as string)
  const flag = (key: keyof FluxerConfig): boolean =>
    typeof input[key] === 'boolean' ? (input[key] as boolean) : (DEFAULT_CONFIG[key] as boolean)
  return {
    serverUrl: normalizeServerUrl(text('serverUrl', 500)) ?? DEFAULT_SERVER_URL,
    trigger: input.trigger === 'agent' ? 'agent' : 'webhook',
    webhookUrl: text('webhookUrl', 2000),
    workspaceId: text('workspaceId', 500),
    agent: text('agent', 64) || DEFAULT_CONFIG.agent,
    extraInstructions: text('extraInstructions', 4000),
    respondToDMs: flag('respondToDMs'),
    ignoreBots: flag('ignoreBots'),
    allowedChannels: idList(input.allowedChannels),
    dmAllowedUsers: idList(input.dmAllowedUsers),
    onlyInThreads: flag('onlyInThreads'),
    allowedUsers: idList(input.allowedUsers),
    allowedRoles: idList(input.allowedRoles),
    blockedUsers: idList(input.blockedUsers),
    ownerUsers: idList(input.ownerUsers),
    applicationId: typeof input.applicationId === 'string' && ID_PATTERN.test(input.applicationId) ? input.applicationId : '',
    reactions: flag('reactions'),
    orcaBot: text('orcaBot', 100).trim(),
    avatarPath: text('avatarPath', 1000).trim()
  }
}

const ID_PATTERN = /^[0-9]{1,20}$/
const MAX_IDS = 100

function idList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((id): id is string => typeof id === 'string' && ID_PATTERN.test(id)))].slice(0, MAX_IDS)
    : []
}

type StoredIdentity = { state: IdentityState; applied: AppliedMap; fingerprint: string | null }

function parseIdentity(raw: unknown): StoredIdentity {
  const stored = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<StoredIdentity>
  const state = typeof stored.state === 'object' && stored.state !== null ? stored.state : null
  return {
    state: state ? { ...emptyIdentity(), ...state, retryAt: null, status: state.status === 'syncing' ? 'error' : state.status } : emptyIdentity(),
    applied: typeof stored.applied === 'object' && stored.applied !== null ? stored.applied : {},
    fingerprint: typeof stored.fingerprint === 'string' ? stored.fingerprint : null
  }
}

function parseOAuthState(raw: unknown): OAuthState {
  if (typeof raw !== 'object' || raw === null) {
    return emptyOAuthState()
  }
  const state = raw as Partial<OAuthState>
  return {
    clients: typeof state.clients === 'object' && state.clients !== null ? state.clients : {},
    tokens: typeof state.tokens === 'object' && state.tokens !== null ? state.tokens : {}
  }
}

/** The text without one pair of surrounding backticks (`CODE` or ```CODE```). */
export function unquoteCode(text: string): string {
  return text.trim().replace(/^(`{1,3})([^`]*)\1$/, '$2').trim()
}

/**
 * True when `text` holds the owner code, whatever stands between its characters: spaces, dashes,
 * dots, underscores, zero-width spaces, backticks or other words around it.
 */
export function containsCode(text: string, code: string): boolean {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(code)
}

/**
 * An admin grant, stored by its hash: which owner message it unlocks the admin tools for, and the
 * MCP session that first used it (null until then).
 */
type Grant = { messageId: string; authorId: string; expiresAt: number; session: string | null }

function grantKey(grant: string): string {
  return createHash('sha256').update(grant).digest('hex')
}

type Pending = {
  messageId: string
  channelId: string
  /** The thread the message was in, or the DM channel: a post there without reply_to answers it. */
  conversationId: string | null
  terminalId: string | null
  createdAt: number
  /** False when the wake came from a click on the bot's own message: no 👀/✅ there. */
  reactions: boolean
  typingUntil: number
}

type ChoiceOffer = { channelId: string; labels: string[]; createdAt: number }

class FluxerPlugin {
  private config: FluxerConfig = DEFAULT_CONFIG
  private token: string | null = null
  private webhookSecret: string | null = null
  private protection: FluxerState['secretsProtection'] = 'unknown'
  private gateway: FluxerGateway | null = null
  private rest: FluxerRest | null = null
  private botUser: FluxerUser | null = null
  private connection: { state: ConnectionState; detail: string | null } = { state: 'no-token', detail: null }
  private generation = 0
  private retryTimer: unknown = null
  private mcp: McpHttpServer | null = null
  private mcpError: string | null = null
  private oauthState: OAuthState | null = null
  private pairing: { code: string; expiresAt: number } | null = null
  private ownerClaim: { code: string; expiresAt: number; failures: number } | null = null
  /** Why the last owner code ended without a pairing, until a new code is made or someone pairs. */
  private ownerClaimEnded: OwnerClaimEnd | null = null
  private ownerNames: Record<string, string> = {}
  private readonly grants = new Map<string, Grant>()
  private endpoints: InstanceEndpoints | null = null
  private application: { id: string | null; error: string | null } = { id: null, error: null }
  private setup: { code: string; createdAt: number; expiresAt: number; failures: number } | null = null
  /** The setup session a used setup code turned into, kept as a hash. */
  private setupSession: { key: string; expiresAt: number } | null = null
  private setupExpiryTimer: unknown = null
  private readonly recent = new RecentIds()
  /** Deleted messages, so a wake still being delivered does not start waiting for an answer. */
  private readonly deleted = new RecentIds()
  private readonly wakeWindow = new SlidingWindow(WAKES_PER_MINUTE, 60_000)
  private inbox: WakeEvent[] = []
  private readonly pending = new Map<string, Pending>()
  private readonly typingTimers = new Map<string, unknown>()
  private readonly choices = new Map<string, ChoiceOffer>()
  private followed = new Set<string>()
  private readonly channelTypes = new Map<string, number>()
  private lastWake: LastWake | null = null
  private lastStatusKey = ''
  private identity: StoredIdentity = parseIdentity(null)
  private identityChain: Promise<void> = Promise.resolve()
  private identityPollTimer: unknown = null
  private identityRetryTimer: unknown = null
  private identityRetries = 0
  private stopped = false
  private readonly tools
  private readonly access: AccessRequests
  private writes: Promise<unknown> = Promise.resolve()

  constructor(private readonly orca: OrcaWorkerApi) {
    const rest = (): FluxerRest => {
      if (!this.rest || !this.botUser) {
        throw new Error('The Fluxer plugin is not connected. Set the bot token in the Fluxer panel, or through /setup on a server without one.')
      }
      return this.rest
    }
    this.access = new AccessRequests({
      config: () => this.config,
      validate: (patch) => void this.validateConfig({ ...this.config, ...patch }),
      save: (patch, expected) =>
        this.saveConfig(patch, (current) => {
          if (JSON.stringify(accessOf(current)) !== expected) throw new StaleAccess()
        }),
      rest,
      botUserId: () => this.botUser?.id ?? null,
      now: () => runtime.clock.now(),
      log: (message) => this.orca.log(message)
    })
    const adminTools = createAdminTools({
      changeAccess: (ownerId, change) => this.access.change(ownerId, change),
      rest,
      checkGrant: (grant, eventMessageId, session) => this.checkGrant(grant, eventMessageId, session),
      inviteBase: () => this.endpoints?.invite ?? `${this.endpoints?.webapp ?? this.config.serverUrl}/invite`
    })
    const accessGet: McpTool = {
      name: 'fluxer_access_get',
      title: 'Who can wake the Fluxer bot',
      description:
        'The access settings: who (allowedUsers) and which roles (allowedRoles) may wake the bot in channels, in which channels (allowedChannels), only in threads or not, blocked users, whether DMs wake it (respondToDMs) and the DM list (dmAllowedUsers). An empty allowed list means everyone, or every channel; an empty DM list means only owners. Change them with fluxer_access_set.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      call: async () => ({ text: JSON.stringify({ ...accessOf(this.config), ownerUsers: this.config.ownerUsers }, null, 2) })
    }
    const lookup = createLookupTool({
      rest,
      botUserId: () => this.botUser?.id ?? null,
      canDm: (userId) => dmRefusal(this.config, userId) === null
    })
    this.tools = guardTools([...createTools({
      rest,
      botUserId: () => this.botUser?.id ?? null,
      inbox: () => this.inbox,
      posted: (channelId, replyTo) => this.onPosted(channelId, replyTo),
      followThread: (threadId) => this.follow(threadId),
      leftThread: (threadId) => this.leaveThreadState(threadId),
      isFollowedThread: (threadId) => this.followed.has(threadId),
      isThread: (channelId) => isThreadChannel(this.channelTypes.get(channelId)),
      readFile: (path) => runtime.readUpload(path),
      choicesPosted: (channelId, messageId, labels) => this.offerChoices(channelId, messageId, labels),
      saveAttachment: (messageId, attachmentId, filename, url, size) =>
        this.saveAttachment(messageId, attachmentId, filename, url, size),
      isDownload: (path) => isInside(path, runtime.downloadDir)
    }), lookup, accessGet, ...adminTools], {
      postTarget: (to) => this.postTarget(rest(), to),
      isProtected: (messageId) => this.access.isNotice(messageId)
    })
  }

  /** Where fluxer_post may post: a DM only with people the bot may DM, every one of them. */
  private async postTarget(
    rest: FluxerRest,
    to: { userId: string } | { channelId: string; refuseGroup?: boolean }
  ): Promise<{ channelId: string; warning?: string }> {
    let channelId: string
    let recipients: string[]
    if ('userId' in to) {
      const refusal = dmRefusal(this.config, to.userId)
      if (refusal) throw new Error(refusal)
      channelId = (await rest.openDm(to.userId)).id
      recipients = [to.userId]
    } else {
      channelId = to.channelId
      const known = this.channelTypes.get(channelId)
      if (known !== undefined && !isDirectChannel(known)) return { channelId }
      let channel: FluxerChannel
      try {
        channel = await rest.getChannel(channelId)
      } catch (error) {
        // No such channel: the post itself fails.
        if (error instanceof FluxerHttpError && error.status === 404) return { channelId }
        throw error
      }
      this.rememberChannels([channel])
      if (!isDirectChannel(channel.type)) return { channelId }
      if (to.refuseGroup && channel.type === ChannelType.GroupDM) {
        throw new Error('The bot does not edit messages or add reactions in a group DM')
      }
      recipients = (channel.recipients ?? []).map((user) => user.id).filter((id) => id !== this.botUser?.id)
      if (recipients.length === 0) {
        throw new Error('Fluxer did not say who is in this DM, so the bot does not post there. Use user_id.')
      }
      for (const id of recipients) {
        const refusal = dmRefusal(this.config, id)
        if (refusal) throw new Error(refusal)
      }
    }
    return this.config.respondToDMs
      ? { channelId }
      : { channelId, warning: 'DMs do not wake the agent here (respondToDMs is off): an answer to this message will not wake you.' }
  }

  async start(): Promise<void> {
    this.registerHandlers()
    this.orca.events.on('agent.status.changed', (payload) => this.onAgentStatus(payload))
    this.config = sanitizeConfig(await this.orca.storage.get(KEY.config))
    const followed = await this.orca.storage.get(KEY.followed)
    this.followed = new Set(Array.isArray(followed) ? followed.filter((id): id is string => typeof id === 'string') : [])
    this.protection = await this.readProtection()
    this.token = await this.safeSecret(KEY.token)
    this.webhookSecret = await this.safeSecret(KEY.webhookSecret)
    this.identity = parseIdentity(await this.orca.storage.get(KEY.identity))
    const names = await this.orca.storage.get(KEY.ownerNames)
    this.ownerNames = typeof names === 'object' && names !== null && !Array.isArray(names) ? (names as Record<string, string>) : {}
    this.scheduleIdentityPoll()
    // A code file left by a crash is stale: no code in memory matches it.
    await this.voidSetupCode()
    // Always listening: /setup must work before there is a token, and Orca checks the MCP
    // server's sign-in as soon as the plugin is on. Tools answer "not connected" until then.
    await this.ensureMcp()
    if (this.token) {
      void this.connect()
    } else {
      this.publish()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of [this.identityPollTimer, this.identityRetryTimer]) {
      if (timer !== null) runtime.timers.clearTimeout(timer)
    }
    this.identityPollTimer = null
    this.identityRetryTimer = null
    for (const id of this.typingTimers.keys()) this.stopTyping(id)
    await this.voidSetupCode()
    this.setupSession = null
    this.disconnect()
    await this.mcp?.stop()
    this.mcp = null
  }

  // ---- connection ----

  private async connect(): Promise<void> {
    const generation = ++this.generation
    this.disconnect(false)
    if (!this.token) {
      this.setConnection('no-token', null)
      return
    }
    const token = this.token
    this.setConnection('discovering', null)
    await this.ensureMcp()
    try {
      const endpoints = await this.discover()
      const rest = new FluxerRest({ api: endpoints.api, token, fetch: runtime.fetch, clock: runtime.clock })
      const user = await rest.getCurrentUser()
      const application = await this.readApplication(rest)
      if (generation !== this.generation || this.stopped) {
        return
      }
      this.endpoints = endpoints
      this.application = application
      this.rest = rest
      this.botUser = user
      this.gateway = new FluxerGateway({
        url: endpoints.gateway,
        token,
        createSocket: runtime.createSocket,
        timers: runtime.timers,
        random: runtime.random,
        onDispatch: (event, data) => this.onDispatch(event, data),
        onState: (state, detail) => this.onGatewayState(state, detail)
      })
      this.gateway.start()
      void this.syncIdentity()
    } catch (error) {
      if (generation !== this.generation || this.stopped) {
        return
      }
      if (error instanceof FluxerHttpError && error.status === 401) {
        this.setConnection('failed', 'Fluxer rejected the bot token. Paste a new one in the Fluxer panel.')
        void this.notify('Fluxer bot token rejected', 'Open the Fluxer panel in Orca and paste a new bot token.')
        return
      }
      this.setConnection('failed', `${describe(error)}; retrying in 30 s`)
      this.retryTimer = runtime.timers.setTimeout(() => {
        this.retryTimer = null
        if (generation === this.generation) {
          void this.connect()
        }
      }, RETRY_MS)
    }
  }

  /** The bot's application id, for the invite link (fluxer_api OAuth2Controller `GET /applications/@me`). */
  private async readApplication(rest: FluxerRest): Promise<{ id: string | null; error: string | null }> {
    try {
      const application = await rest.request<{ id?: unknown }>('GET', '/applications/@me')
      const id = typeof application?.id === 'string' && ID_PATTERN.test(application.id) ? application.id : null
      return { id, error: id ? null : 'Fluxer did not return the application id' }
    } catch (error) {
      return { id: null, error: `Could not read the application id: ${describe(error)}` }
    }
  }

  private disconnect(bumpGeneration = true): void {
    if (bumpGeneration) {
      this.generation += 1
    }
    if (this.retryTimer !== null) {
      runtime.timers.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const gateway = this.gateway
    this.gateway = null
    gateway?.stop()
    this.rest = null
    this.botUser = null
  }

  private async discover(): Promise<InstanceEndpoints> {
    try {
      return await discoverInstance(this.config.serverUrl, runtime.fetch)
    } catch (error) {
      if (this.config.serverUrl === DEFAULT_SERVER_URL) {
        return OFFICIAL_ENDPOINTS
      }
      throw new Error(`Could not read ${this.config.serverUrl}/.well-known/fluxer: ${describe(error)}`)
    }
  }

  private onGatewayState(state: GatewayState, detail?: string): void {
    if (state === 'failed') {
      const message =
        detail?.includes('4004') === true
          ? 'Fluxer rejected the bot token. Paste a new one in the Fluxer panel.'
          : `Gateway closed for good (${detail ?? 'unknown'})`
      this.setConnection('failed', message)
      return
    }
    this.setConnection(state, state === 'ready' ? null : (detail ?? null))
  }

  private setConnection(state: ConnectionState, detail: string | null): void {
    this.connection = { state, detail }
    this.publish()
  }

  // ---- gateway events ----

  private onDispatch(event: string, data: unknown): void {
    const record = data as Record<string, unknown> | null
    switch (event) {
      case 'READY': {
        const user = (record?.user ?? null) as FluxerUser | null
        if (user?.id) {
          this.botUser = user
        }
        this.rememberChannels(record?.private_channels)
        this.publish()
        return
      }
      case 'GUILD_CREATE':
        this.rememberChannels(record?.channels)
        this.rememberChannels(record?.threads)
        return
      case 'THREAD_LIST_SYNC':
        this.rememberChannels(record?.threads)
        return
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        this.rememberChannels([data])
        return
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE': {
        const id = typeof record?.id === 'string' ? record.id : null
        if (id) {
          this.channelTypes.delete(id)
          this.unfollow(id)
        }
        return
      }
      case 'MESSAGE_CREATE':
        void this.onMessage(data as MessageCreateEvent).catch((error: unknown) =>
          this.orca.log(`message: ${describe(error)}`)
        )
        return
      case 'MESSAGE_DELETE':
        this.onMessagesDeleted([record?.id])
        return
      case 'MESSAGE_DELETE_BULK':
        this.onMessagesDeleted(Array.isArray(record?.ids) ? (record.ids as unknown[]) : [])
        return
      // MESSAGE_UPDATE is ignored on purpose: an edit never wakes the agent a second time. Orca's own
      // local connectors (Lark, Telegram) handle no edit events either.
      case 'MESSAGE_REACTION_ADD':
        void this.onReaction(data as ReactionEvent).catch((error: unknown) =>
          this.orca.log(`reaction: ${describe(error)}`)
        )
        return
      default:
        return
    }
  }

  private rememberChannels(raw: unknown): void {
    if (!Array.isArray(raw)) {
      return
    }
    for (const entry of raw as Partial<FluxerChannel>[]) {
      if (typeof entry?.id === 'string' && typeof entry.type === 'number') {
        this.channelTypes.delete(entry.id)
        this.channelTypes.set(entry.id, entry.type)
      }
    }
    while (this.channelTypes.size > MAX_CHANNEL_TYPES) {
      const oldest = this.channelTypes.keys().next().value
      if (oldest === undefined) break
      this.channelTypes.delete(oldest)
    }
  }

  private async onMessage(message: MessageCreateEvent): Promise<void> {
    const bot = this.botUser
    if (!bot || !message?.id || !message.channel_id) {
      return
    }
    if (message.channel_type === undefined && this.channelTypes.has(message.channel_id)) {
      message.channel_type = this.channelTypes.get(message.channel_id)
    }
    if (await this.ownerPairing(message, bot)) {
      return
    }
    const wake = classifyMessage(message, this.filterConfig(bot))
    if (!wake || !this.recent.add(message.id)) {
      return
    }
    await this.dispatchWake(wake, true)
  }

  /** Rate-limits a wake, hands it to the agent and tracks it until the agent answers. */
  private async dispatchWake(wake: Wake, reactToMessage: boolean): Promise<void> {
    const message = wake.message
    if (this.deleted.has(message.id)) {
      return
    }
    const now = runtime.clock.now()
    if (this.wakeWindow.waitMs(now) > 0) {
      this.recordWake(wakeEvent(wake, this.config.serverUrl), false, `More than ${WAKES_PER_MINUTE} wakes a minute; skipped`)
      return
    }
    this.wakeWindow.record(now)
    const inThread = isThreadChannel(message.channel_type)
    if (inThread && wake.kind === 'mention') {
      this.follow(message.channel_id)
    }
    const event = wakeEvent(wake, this.config.serverUrl)
    this.inbox = [event, ...this.inbox].slice(0, INBOX_SIZE)

    // The grant goes only to the agent, never into the inbox that fluxer_find reads back.
    const delivered = this.withGrant(event)
    const outcome =
      this.config.trigger === 'agent' ? await this.launchAgent(delivered) : await this.callWebhook(delivered)
    this.recordWake(event, outcome.ok, outcome.ok ? null : outcome.error)
    if (!outcome.ok || this.deleted.has(message.id)) {
      return
    }
    this.addPending({
      messageId: message.id,
      channelId: message.channel_id,
      conversationId: inThread || wake.kind === 'dm' ? message.channel_id : null,
      terminalId: outcome.terminalId,
      createdAt: now,
      reactions: reactToMessage
    })
    if (this.config.reactions && reactToMessage) {
      await this.react(message.channel_id, message.id, EYES)
    }
    this.publish()
  }

  /**
   * A deleted message can no longer be answered: its wait ends (no typing, no ✅ on nothing), its
   * offered choices go, and its text leaves the inbox that fluxer_find reads. An agent that was
   * already launched keeps running; the plugin cannot stop it.
   */
  private onMessagesDeleted(ids: unknown[]): void {
    let changed = false
    for (const id of ids) {
      if (typeof id !== 'string') continue
      this.deleted.add(id)
      this.choices.delete(id)
      this.access.deleted(id)
      const pending = this.pending.get(id)
      if (pending) {
        this.pending.delete(id)
        this.stopTyping(pending.channelId)
        changed = true
      }
      const before = this.inbox.length
      this.inbox = this.inbox.filter((event) => event.message_id !== id)
      changed = changed || this.inbox.length !== before
    }
    if (changed) {
      this.publish()
    }
  }

  // ---- reaction choices ----

  private offerChoices(channelId: string, messageId: string, labels: string[]): void {
    const cutoff = runtime.clock.now() - CHOICE_TTL_MS
    for (const [id, offer] of this.choices) {
      if (offer.createdAt < cutoff || this.choices.size >= MAX_CHOICES_TRACKED) {
        this.choices.delete(id)
      }
    }
    this.choices.set(messageId, { channelId, labels, createdAt: runtime.clock.now() })
  }

  /** A click on 1️⃣…5️⃣ under a message the bot offered choices on wakes the agent with that option. */
  private async onReaction(reaction: ReactionEvent): Promise<void> {
    const bot = this.botUser
    if (!bot || !reaction?.message_id || reaction.user_id === bot.id) {
      return
    }
    // An owner answering an access confirmation: handled by the plugin, no agent wakes.
    if (await this.access.onReaction(reaction)) {
      return
    }
    if (this.config.ignoreBots && reaction.member?.user?.bot) {
      return
    }
    const offer = this.choices.get(reaction.message_id)
    if (!offer || offer.channelId !== reaction.channel_id) {
      return
    }
    if (runtime.clock.now() - offer.createdAt > CHOICE_TTL_MS) {
      this.choices.delete(reaction.message_id)
      return
    }
    const index = CHOICE_EMOJIS.indexOf(reaction.emoji?.name)
    const label = index >= 0 ? offer.labels[index] : undefined
    if (label === undefined) {
      return
    }
    const type = this.channelTypes.get(reaction.channel_id)
    const config = this.filterConfig(bot)
    const isDm = !reaction.guild_id && (type === undefined || isDirectChannel(type))
    // Same rules as a message: who may wake the bot in a DM, and which channels it listens in.
    if (config.blockedUsers?.has(reaction.user_id)) {
      return
    }
    if (isDm ? !config.respondToDMs || !config.dmAllowedUsers.has(reaction.user_id) : config.allowedChannels.size > 0 && !config.allowedChannels.has(reaction.channel_id)) {
      return
    }
    if (!isDm && ((config.onlyInThreads && !isThreadChannel(type)) || !mayAsk(config, reaction.user_id, reaction.member?.roles))) {
      return
    }
    if (!this.recent.add(`choice:${reaction.message_id}`)) {
      return
    }
    this.choices.delete(reaction.message_id)
    const message = {
      id: reaction.message_id,
      channel_id: reaction.channel_id,
      guild_id: reaction.guild_id ?? undefined,
      channel_type: type,
      author: { id: reaction.user_id, username: this.ownerNames[reaction.user_id] ?? reaction.user_id },
      content: label,
      attachments: []
    } as unknown as MessageCreateEvent
    await this.dispatchWake({ kind: 'choice', message, text: label }, false)
  }

  private async saveAttachment(messageId: string, attachmentId: string, filename: string, url: string, size?: number): Promise<string> {
    const tooLarge = `${filename} is larger than 25 MB`
    if (size !== undefined && size > MAX_DOWNLOAD_BYTES) {
      throw new Error(tooLarge)
    }
    const response = await runtime.fetch(url, { method: 'GET' })
    if (!response.ok) {
      throw new Error(`Downloading ${filename} failed: HTTP ${response.status}`)
    }
    if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel()
      throw new Error(tooLarge)
    }
    const data = await readCapped(response, MAX_DOWNLOAD_BYTES)
    if (!data) {
      throw new Error(tooLarge)
    }
    return runtime.saveDownload(messageId, attachmentId, filename, data)
  }

  private filterConfig(bot: FluxerUser): FilterConfig {
    return {
      botUserId: bot.id,
      respondToDMs: this.config.respondToDMs,
      ignoreBots: this.config.ignoreBots,
      followedThreads: this.followed,
      allowedChannels: new Set(this.config.allowedChannels),
      // DMs only from listed people and owners; with neither, no DM wakes the agent.
      dmAllowedUsers: new Set([...this.config.dmAllowedUsers, ...this.config.ownerUsers]),
      onlyInThreads: this.config.onlyInThreads,
      // Owners may always ask in channels once a "who can ask" list is set.
      allowedUsers:
        this.config.allowedUsers.length > 0 || this.config.allowedRoles.length > 0
          ? new Set([...this.config.allowedUsers, ...this.config.ownerUsers])
          : new Set<string>(),
      allowedRoles: new Set(this.config.allowedRoles),
      blockedUsers: new Set(this.config.blockedUsers)
    }
  }

  // ---- owner pairing and admin grants ----

  /**
   * While an owner code waits, a DM, or a channel message that would wake the agent (a mention, a
   * reply to the bot, a post in a followed thread), that is the code alone, bare or in backticks,
   * pairs its sender as owner. A message that is code-shaped alone but wrong counts as a wrong try.
   * A DM that holds the real code in any other form ("ABCD-EFGH please", "ABCD EFGH") is held back
   * with a warning reaction but is not a wrong try. A channel message the bot sees that holds the
   * real code and does not pair (extra text, no mention, a channel outside allowedChannels) voids
   * the code at once: everyone in that channel has seen it. None of these, and no DM meanwhile,
   * reach the agent; other channel messages, code-like or not ("TASK-2345", "DATABASE"), go on as
   * usual. True when the message was used here.
   */
  private async ownerPairing(message: MessageCreateEvent, bot: FluxerUser): Promise<boolean> {
    const claim = this.ownerClaim
    if (!claim) {
      return false
    }
    if (claim.expiresAt < runtime.clock.now()) {
      this.ownerClaim = null
      this.publish()
      return false
    }
    const author = message.author
    if (!author || author.id === bot.id || author.bot || message.webhook_id) {
      return false
    }
    const isDm = !message.guild_id
    const text = stripMention(message.content ?? '', bot.id)
    const bare = unquoteCode(text).toUpperCase()
    const exact = OWNER_CODE_PATTERN.test(bare)
    const holdsCode = containsCode(text, claim.code)
    if (!isDm) {
      // A channel message the agent would not see (outside allowedChannels, no mention, reply or
      // followed thread) is left to the filter, which drops it; the bot does not pair there.
      const wakes = classifyMessage(message, this.filterConfig(bot)) !== null
      if (holdsCode && !(wakes && exact)) {
        this.ownerClaim = null
        this.ownerClaimEnded = 'exposed'
        this.orca.log('owner pairing: the code appeared in a channel message; the code is void')
        this.publish()
        if (this.recent.add(message.id)) {
          await this.react(message.channel_id, message.id, FAILED)
        }
        return true
      }
      if (!wakes) {
        return false
      }
    }
    if (!exact) {
      if (!holdsCode) {
        return isDm
      }
      if (this.recent.add(message.id)) {
        await this.react(message.channel_id, message.id, FAILED)
      }
      return true
    }
    if (!this.recent.add(message.id)) {
      return true
    }
    if (!safeEqual(bare.replace('-', ''), claim.code)) {
      claim.failures += 1
      if (claim.failures >= MAX_OWNER_CLAIM_FAILURES) {
        this.ownerClaim = null
        this.ownerClaimEnded = 'wrong-tries'
        this.orca.log('owner pairing: too many wrong codes; the code is void')
        this.publish()
      }
      await this.react(message.channel_id, message.id, FAILED)
      return true
    }
    this.ownerClaim = null
    this.ownerClaimEnded = null
    const previousOwners = this.config.ownerUsers
    const add = (list: string[]): string[] => [...new Set([...list, author.id])]
    try {
      await this.writeConfig((current) =>
        this.validateConfig({
          ...current,
          ownerUsers: add(current.ownerUsers),
          dmAllowedUsers: add(current.dmAllowedUsers),
          respondToDMs: true
        })
      )
    } catch (error) {
      this.orca.log(`owner pairing failed: ${describe(error)}`)
      this.publish()
      await this.react(message.channel_id, message.id, FAILED)
      return true
    }
    this.ownerNames = { ...this.ownerNames, [author.id]: author.username }
    await this.orca.storage.set(KEY.ownerNames, this.ownerNames)
    this.orca.log(`owner paired: ${author.username} (${author.id})`)
    await this.react(message.channel_id, message.id, DONE)
    await this.tellOwners(previousOwners, author)
    this.publish()
    return true
  }

  /**
   * Tells the owners there were before a pairing who the new owner is, by DM, so a pairing they did
   * not expect does not go unnoticed. The message never holds the code.
   */
  private async tellOwners(owners: string[], added: FluxerUser): Promise<void> {
    const rest = this.rest
    if (!rest) {
      return
    }
    for (const owner of owners) {
      if (owner === added.id) {
        continue
      }
      try {
        const dm = await rest.openDm(owner)
        await rest.createMessage(dm.id, {
          content: `Fluxer bot: ${added.username} (id ${added.id}) was just paired as an owner. If you did not expect this, remove them in the Fluxer panel in Orca.`
        })
      } catch (error) {
        this.orca.log(`owner pairing: could not tell owner ${owner}: ${describe(error)}`)
      }
    }
  }

  /**
   * `owner.claim` over /setup: only while the bot has no owner. A shell on this host may be an agent
   * a stranger talked into running commands; with an owner in place, more owners are paired from the
   * Fluxer panel, or after `plugin.reset` on a fresh setup.
   */
  private newSetupOwnerClaim(): OwnerClaim {
    if (this.config.ownerUsers.length > 0) {
      throw hostCode(
        'invalid_params',
        'This bot already has an owner, so /setup cannot pair another one. Pair more owners with "Pair another owner" in the Fluxer panel in Orca.'
      )
    }
    return this.newOwnerClaim()
  }

  private newOwnerClaim(): OwnerClaim {
    const code = randomCode()
    const expiresAt = runtime.clock.now() + OWNER_CLAIM_TTL_MS
    this.ownerClaim = { code, expiresAt, failures: 0 }
    this.ownerClaimEnded = null
    this.publish()
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt }
  }

  /**
   * An owner's event, with a fresh admin grant bound to this message and author. A choice gets none:
   * the owner only clicked, and its text is a label the agent wrote, maybe at a stranger's asking.
   */
  private withGrant(event: WakeEvent): WakeEvent {
    if (event.kind === 'choice' || !this.config.ownerUsers.includes(event.author.id)) {
      return event
    }
    const now = runtime.clock.now()
    for (const [key, entry] of this.grants) {
      if (entry.expiresAt < now || this.grants.size >= MAX_GRANTS) {
        this.grants.delete(key)
      }
    }
    const grant = randomBytes(24).toString('base64url')
    this.grants.set(grantKey(grant), {
      messageId: event.message_id,
      authorId: event.author.id,
      expiresAt: now + GRANT_TTL_MS,
      session: null
    })
    return { ...event, admin_grant: grant }
  }

  private checkGrant(grant: string, eventMessageId: string, session: string): string {
    if (this.config.ownerUsers.length === 0) {
      throw new Error('Admin tools are off: this Fluxer bot has no owner yet. Pair one with fluxer-setup.')
    }
    const key = grant === '' ? null : grantKey(grant)
    const entry = key ? this.grants.get(key) : undefined
    if (!key || !entry) {
      throw new Error("Admin tools need the admin_grant of an owner's message. This event has none, so the request did not come from an owner.")
    }
    if (entry.expiresAt < runtime.clock.now()) {
      this.grants.delete(key)
      throw new Error('This admin grant has expired (grants last 10 minutes). Ask the owner to send the request again.')
    }
    if (entry.messageId !== eventMessageId) {
      throw new Error('This admin grant belongs to another message.')
    }
    if (!this.config.ownerUsers.includes(entry.authorId)) {
      throw new Error('The sender of this message is no longer an owner.')
    }
    if (entry.session !== null && entry.session !== session) {
      throw new Error("This admin grant is in use by another agent session. Ask the owner to send the request again.")
    }
    // The first use ties the grant to this session, so a later wake cannot reuse it.
    entry.session = session
    return entry.authorId
  }

  private async launchAgent(
    event: WakeEvent
  ): Promise<{ ok: true; terminalId: string | null } | { ok: false; error: string }> {
    if (!this.config.workspaceId || !this.config.agent) {
      return { ok: false, error: 'Pick a workspace and an agent in the Fluxer panel' }
    }
    try {
      const result = await this.orca.host.call('agent.launch', {
        workspaceId: this.config.workspaceId,
        agent: this.config.agent,
        prompt: agentPrompt(event, this.config.extraInstructions)
      })
      return { ok: true, terminalId: result.terminalId }
    } catch (error) {
      return { ok: false, error: `agent.launch failed: ${describe(error)}` }
    }
  }

  private async callWebhook(
    event: WakeEvent
  ): Promise<{ ok: true; terminalId: null } | { ok: false; error: string }> {
    if (!isValidWebhookUrl(this.config.webhookUrl)) {
      return { ok: false, error: 'Paste the automation webhook URL in the Fluxer panel' }
    }
    const delivery = await deliverWebhook({
      url: this.config.webhookUrl,
      secret: this.webhookSecret,
      event,
      fetch: runtime.fetch,
      now: runtime.clock.now()
    })
    return delivery.ok ? { ok: true, terminalId: null } : { ok: false, error: `Webhook: ${delivery.error}` }
  }

  private recordWake(event: WakeEvent, ok: boolean, error: string | null): void {
    this.lastWake = {
      at: runtime.clock.now(),
      kind: event.kind,
      channelId: event.channel_id,
      messageId: event.message_id,
      author: event.author.username,
      ok,
      error
    }
    if (!ok) {
      this.orca.log(`wake ${event.message_id}: ${error ?? 'failed'}`)
    }
    this.publish()
  }

  // ---- seen / done reactions ----

  private addPending(entry: Omit<Pending, 'typingUntil'>): void {
    const cutoff = runtime.clock.now() - PENDING_TTL_MS
    for (const [id, pending] of this.pending) {
      if (pending.createdAt < cutoff || this.pending.size >= MAX_PENDING) {
        this.pending.delete(id)
      }
    }
    this.pending.set(entry.messageId, { ...entry, typingUntil: runtime.clock.now() + TYPING_MAX_MS })
    this.startTyping(entry.channelId)
  }

  /**
   * Shows "typing…" while the agent works, one request per channel however many replies wait there.
   * A wait ends when its message is answered, or after 10 minutes.
   */
  private startTyping(channelId: string): void {
    if (this.typingTimers.has(channelId)) {
      return
    }
    const tick = (): void => {
      if (this.stopped || !this.typingWanted(channelId)) {
        this.typingTimers.delete(channelId)
        return
      }
      void this.rest?.typing(channelId).catch(() => undefined)
      this.typingTimers.set(channelId, runtime.timers.setTimeout(tick, TYPING_INTERVAL_MS))
    }
    tick()
  }

  private typingWanted(channelId: string): boolean {
    const now = runtime.clock.now()
    return [...this.pending.values()].some((pending) => pending.channelId === channelId && now <= pending.typingUntil)
  }

  /** Cancels the channel's typing timer unless another reply is still waited for there. */
  private stopTyping(channelId: string): void {
    const handle = this.typingTimers.get(channelId)
    if (handle !== undefined && (this.stopped || !this.typingWanted(channelId))) {
      runtime.timers.clearTimeout(handle)
      this.typingTimers.delete(channelId)
    }
  }

  private onPosted(channelId: string, replyTo: string | null): void {
    if (replyTo && this.pending.has(replyTo)) {
      void this.resolve(replyTo, DONE)
      return
    }
    for (const pending of this.pending.values()) {
      if (pending.conversationId === channelId) {
        void this.resolve(pending.messageId, DONE)
        return
      }
    }
  }

  private onAgentStatus(payload: PluginEvents['agent.status.changed']): void {
    if (!payload.terminalId || payload.state !== 'done') {
      return
    }
    for (const pending of this.pending.values()) {
      if (pending.terminalId === payload.terminalId) {
        const outcome = payload.mainAgent?.outcome
        const failed = outcome === 'failure' || outcome === 'cancellation' || outcome === 'interruption'
        void this.resolve(pending.messageId, failed ? FAILED : DONE)
        if (failed) {
          void this.notifyFailure(pending.channelId, pending.messageId)
        }
        return
      }
    }
  }

  /**
   * Orca gives a plugin no final agent message, so this is the closest to Slack's "send the last
   * message back": when the agent ends in failure, say so in the channel instead of only a ⚠️.
   */
  private async notifyFailure(channelId: string, messageId: string): Promise<void> {
    try {
      await this.rest?.createMessage(channelId, { content: FAILURE_NOTICE, replyTo: messageId })
    } catch (error) {
      this.orca.log(`failure notice on ${messageId}: ${describe(error)}`)
    }
  }

  private async resolve(messageId: string, emoji: string): Promise<void> {
    const pending = this.pending.get(messageId)
    if (!pending) {
      return
    }
    this.pending.delete(messageId)
    this.stopTyping(pending.channelId)
    if (this.config.reactions && pending.reactions) {
      await this.react(pending.channelId, messageId, EYES, true)
      await this.react(pending.channelId, messageId, emoji)
    }
    this.publish()
  }

  private async react(channelId: string, messageId: string, emoji: string, remove = false): Promise<void> {
    const rest = this.rest
    if (!rest) {
      return
    }
    try {
      if (remove) {
        await rest.removeReaction(channelId, messageId, emoji)
      } else {
        await rest.addReaction(channelId, messageId, emoji)
      }
    } catch (error) {
      this.orca.log(`reaction ${emoji} on ${messageId}: ${describe(error)}`)
    }
  }

  // ---- followed threads ----

  private follow(threadId: string): void {
    if (this.followed.has(threadId)) {
      return
    }
    this.followed.add(threadId)
    while (this.followed.size > MAX_FOLLOWED) {
      const oldest = this.followed.values().next().value
      if (oldest === undefined) break
      this.followed.delete(oldest)
    }
    void this.saveFollowed()
  }

  private unfollow(threadId: string): void {
    if (this.followed.delete(threadId)) {
      void this.saveFollowed()
    }
  }

  private async leaveThreadState(threadId: string): Promise<void> {
    this.unfollow(threadId)
    const waiting = [...this.pending.values()].filter((pending) => pending.channelId === threadId)
    await Promise.all(waiting.map((pending) => this.resolve(pending.messageId, DONE)))
  }

  private async saveFollowed(): Promise<void> {
    try {
      await this.orca.storage.set(KEY.followed, [...this.followed])
    } catch (error) {
      this.orca.log(`saving followed threads: ${describe(error)}`)
    }
    this.publish()
  }

  // ---- identity: the Orca bot's name and avatar on Fluxer ----

  /** Runs one sync after any running one; the panel and /setup await it. */
  private syncIdentity(manual = false): Promise<void> {
    this.identityChain = this.identityChain
      .then(() => this.runIdentitySync(manual))
      .catch((error: unknown) => this.orca.log(`identity: ${describe(error)}`))
    return this.identityChain
  }

  private async runIdentitySync(manual: boolean): Promise<void> {
    if (this.stopped) {
      return
    }
    if (manual) {
      this.identityRetries = 0
      if (this.identityRetryTimer !== null) {
        runtime.timers.clearTimeout(this.identityRetryTimer)
        this.identityRetryTimer = null
      }
    }
    const wanted = this.config.orcaBot
    if (wanted === '') {
      this.identity = { state: emptyIdentity(), applied: {}, fingerprint: null }
      await this.saveIdentity()
      return
    }
    const base = this.identity.state
    let bot: OrcaBotIdentity
    try {
      bot = await readOrcaBot(runtime.orcaBotsDir, wanted, this.config.avatarPath)
    } catch (error) {
      this.identity.state = { ...base, status: 'error', orcaBot: wanted, error: describe(error), retryAt: null }
      await this.saveIdentity()
      return
    }
    const target: IdentityState = {
      ...base,
      orcaBot: bot.folder,
      targetName: bot.name,
      avatarSource: bot.avatarSource,
      avatarNote: bot.avatarNote,
      avatarFile: bot.avatarFile,
      manualStep: manualStep(bot.name, bot.avatarFile),
      accountNameMatches: this.botUser
        ? this.botUser.username === bot.name || this.botUser.global_name === bot.name
        : null
    }
    const rest = this.rest
    if (!rest || !this.botUser) {
      this.identity.state = { ...target, status: 'error', error: 'Not connected to Fluxer yet; the sync runs once connected', retryAt: null }
      await this.saveIdentity()
      return
    }
    this.identity.state = { ...target, status: 'syncing', error: null }
    this.publish()
    // A manual sync reads each member first and writes the nickname only where Fluxer's differs;
    // the avatar is only sent when its bytes changed (25 avatar changes per 30 minutes per server),
    // and an unverified one at most AVATAR_UNVERIFIED_TRIES times per 30 minutes.
    try {
      const outcome = await syncGuilds(rest, bot, this.identity.applied, base.guilds, manual, runtime.clock.now())
      this.identity.applied = outcome.applied
      if (outcome.retryAfterMs !== null) {
        this.identityRetries += 1
        if (this.identityRetries <= IDENTITY_MAX_RETRIES) {
          const retryAt = runtime.clock.now() + outcome.retryAfterMs
          this.identity.state = { ...target, status: 'error', guilds: outcome.guilds, error: `Fluxer rate limit; trying again (${this.identityRetries}/${IDENTITY_MAX_RETRIES})`, retryAt }
          this.identityRetryTimer = runtime.timers.setTimeout(() => {
            this.identityRetryTimer = null
            void this.syncIdentity()
          }, outcome.retryAfterMs)
        } else {
          this.identity.state = { ...target, status: 'error', guilds: outcome.guilds, error: 'Fluxer kept rate limiting; press Sync again later', retryAt: null }
          this.identity.fingerprint = bot.fingerprint
          this.identityRetries = 0
        }
      } else {
        this.identityRetries = 0
        this.identity.fingerprint = bot.fingerprint
        this.identity.state = { ...target, status: 'ok', guilds: outcome.guilds, syncedAt: runtime.clock.now(), error: null, retryAt: null }
        this.orca.log(`identity: synced "${bot.name}" on ${outcome.guilds.length} server(s)`)
      }
    } catch (error) {
      this.identity.fingerprint = bot.fingerprint
      this.identity.state = { ...target, status: 'error', error: `Fluxer: ${describe(error)}`, retryAt: null }
    }
    await this.saveIdentity()
  }

  /** Every minute: when the Orca bot's name or avatar changed since the last sync, sync again. */
  private scheduleIdentityPoll(): void {
    if (this.stopped) {
      return
    }
    this.identityPollTimer = runtime.timers.setTimeout(() => {
      this.identityPollTimer = null
      void this.pollIdentity().finally(() => this.scheduleIdentityPoll())
    }, IDENTITY_POLL_MS)
  }

  private async pollIdentity(): Promise<void> {
    if (this.config.orcaBot === '' || !this.rest || this.identityRetryTimer !== null) {
      return
    }
    try {
      const bot = await readOrcaBot(runtime.orcaBotsDir, this.config.orcaBot, this.config.avatarPath)
      if (bot.fingerprint !== this.identity.fingerprint) {
        await this.syncIdentity()
      }
    } catch (error) {
      const message = describe(error)
      if (this.identity.state.error !== message) {
        this.identity.state = { ...this.identity.state, status: 'error', error: message }
        await this.saveIdentity()
      }
    }
  }

  private async saveIdentity(): Promise<void> {
    try {
      await this.orca.storage.set(KEY.identity, this.identity as unknown as Parameters<OrcaWorkerApi['storage']['set']>[1])
    } catch (error) {
      this.orca.log(`saving identity: ${describe(error)}`)
    }
    this.publish()
  }

  // ---- MCP server ----

  private async ensureMcp(): Promise<void> {
    if (this.mcp || this.stopped) {
      return
    }
    const server = new McpHttpServer({
      port: runtime.port,
      tools: () => this.tools,
      serverInfo: { name: 'fluxer', version: VERSION },
      log: (message) => this.orca.log(message),
      setup: {
        newCode: () => this.newSetupCode(),
        run: (body) => this.runSetup(body)
      },
      createOAuth: (issuer, resource) =>
        new OAuthServer({
          issuer,
          resource,
          now: () => runtime.clock.now(),
          pairing: { redeem: (code) => this.redeemPairing(code) },
          store: {
            load: async () => {
              this.oauthState ??= parseOAuthState(await this.orca.storage.get(KEY.oauth))
              return this.oauthState
            },
            save: async (state) => {
              this.oauthState = state
              await this.orca.storage.set(KEY.oauth, state as unknown as Parameters<OrcaWorkerApi['storage']['set']>[1])
              this.publish()
            }
          }
        })
    })
    try {
      await server.start()
      this.mcp = server
      this.mcpError = null
    } catch (error) {
      const code = (error as { code?: unknown }).code
      this.mcpError =
        code === 'EADDRINUSE'
          ? `Port ${runtime.port} is taken by another program, so agents cannot reach the Fluxer tools. Close it and restart the connection.`
          : `MCP server did not start: ${describe(error)}`
      this.orca.log(this.mcpError)
    }
  }

  private redeemPairing(code: string): boolean {
    const pairing = this.pairing
    const typed = code.replace(/[\s-]/g, '').toUpperCase()
    if (!pairing || pairing.expiresAt < runtime.clock.now() || !safeEqual(typed, pairing.code)) {
      return false
    }
    this.pairing = null
    this.publish()
    return true
  }

  private newPairing(): void {
    const code = randomCode()
    this.pairing = { code, expiresAt: runtime.clock.now() + PAIRING_TTL_MS }
    this.mcp?.oauth?.resetPairingAttempts()
  }

  // ---- panel and headless setup ----

  /**
   * What the panel can do, by request name. `/setup` runs the same actions for a shell on this
   * host, where no panel can be shown (a windowless `orca serve`).
   */
  private actions(): { [Name in SetupAction]: (input: Record<string, unknown>) => Promise<unknown> } {
    return {
      'state.get': async () => this.snapshot(),
      'config.save': (input) => this.saveSetupConfig(input as Partial<FluxerConfig>),
      'token.set': (input) => this.setToken(input.token),
      'token.clear': () => this.clearToken(),
      'webhookSecret.set': (input) => this.setWebhookSecret(input.secret),
      'pairing.new': async () => this.pairingNew(),
      'mcp.revokeAll': () => this.revokeAll(),
      'connection.restart': () => this.restartConnection(),
      'workspaces.list': () => this.listWorkspaces(),
      'oauth.approve': (input) => this.approveSignIn(input.authorizationUrl),
      'identity.sync': () => this.identitySyncNow(),
      'identity.avatar': () => this.identityAvatar(),
      'owner.claim': async () => this.newSetupOwnerClaim(),
      'owner.status': async () => this.ownerState(),
      'plugin.reset': () => this.resetPlugin()
    }
  }

  private registerHandlers(): void {
    const panels = this.orca.panels
    panels.handle('state.get', () => this.snapshot())
    panels.handle('config.save', (input) => this.saveConfig(input))
    panels.handle('token.set', (input) => this.setToken(input?.token))
    panels.handle('token.clear', () => this.clearToken())
    panels.handle('webhookSecret.set', (input) => this.setWebhookSecret(input?.secret))
    panels.handle('pairing.new', () => this.pairingNew())
    panels.handle('mcp.revokeAll', () => this.revokeAll())
    panels.handle('connection.restart', () => this.restartConnection())
    panels.handle('workspaces.list', () => this.listWorkspaces())
    panels.handle('identity.sync', () => this.identitySyncNow())
    panels.handle('owner.claim', () => this.newOwnerClaim())
  }

  /** Removes everything the plugin keeps: token, signing secret, MCP sign-ins, settings, state. */
  private async resetPlugin(): Promise<ResetReport> {
    const removed: string[] = []
    if (this.token !== null) removed.push('bot token')
    await this.orca.secrets.delete(KEY.token)
    this.token = null
    this.disconnect()
    if (this.webhookSecret !== null) removed.push('webhook signing secret')
    await this.orca.secrets.delete(KEY.webhookSecret)
    this.webhookSecret = null
    const signIns = Object.keys(this.oauthState?.clients ?? {}).length
    await this.revokeAll()
    if (signIns > 0) removed.push(`MCP sign-ins (${signIns})`)
    await this.orca.storage.delete(KEY.oauth)
    this.oauthState = emptyOAuthState()
    if (this.config.ownerUsers.length > 0) removed.push(`owners (${this.config.ownerUsers.length})`)
    if (this.ownerClaim) removed.push('owner pairing code')
    this.ownerClaim = null
    this.ownerClaimEnded = null
    this.grants.clear()
    this.access.clear()
    this.ownerNames = {}
    removed.push('settings (server, webhook URL, Orca bot, DM and channel lists)')
    // A write still on its way must not bring the old settings back.
    await this.writes
    this.config = DEFAULT_CONFIG
    for (const key of [KEY.config, KEY.ownerNames, KEY.followed, KEY.identity]) {
      await this.orca.storage.delete(key)
    }
    this.followed = new Set()
    this.identity = parseIdentity(null)
    this.inbox = []
    this.pending.clear()
    for (const id of this.typingTimers.keys()) this.stopTyping(id)
    this.lastWake = null
    this.pairing = null
    await this.voidSetupCode()
    this.setupSession = null
    if (await stat(runtime.downloadDir).catch(() => null)) {
      await rm(runtime.downloadDir, { recursive: true, force: true })
      removed.push('downloaded attachments')
    }
    removed.push('identity sync state, followed threads and recent wakes')
    this.orca.log('reset: the plugin forgot its token, secrets, sign-ins and settings')
    this.setConnection('no-token', null)
    return { removed }
  }

  private ownerState(): OwnerState {
    const claim = this.ownerClaim && this.ownerClaim.expiresAt > runtime.clock.now() ? this.ownerClaim : null
    return {
      users: this.config.ownerUsers.map((id) => ({ id, name: this.ownerNames[id] ?? null })),
      claimPending: claim !== null,
      claimExpiresAt: claim?.expiresAt ?? null,
      claimEnded: claim ? null : this.ownerClaimEnded,
      adminTools: this.config.ownerUsers.length > 0
    }
  }

  private inviteState(): InviteState {
    const id = this.application.id ?? (this.config.applicationId || null)
    const webApp = this.endpoints?.webapp ?? this.config.serverUrl
    return {
      url: id ? inviteUrl(webApp, id) : null,
      permissions: BOT_PERMISSIONS,
      applicationId: id,
      error: id ? null : this.rest ? this.application.error : null
    }
  }

  private async identityAvatar(): Promise<IdentityAvatar> {
    if (this.config.orcaBot === '') {
      return null
    }
    const bot = await readOrcaBot(runtime.orcaBotsDir, this.config.orcaBot, this.config.avatarPath)
    if (!bot.avatar) {
      return null
    }
    const extension = bot.avatar.dataUri.startsWith('data:image/jpeg') ? 'jpg' : 'png'
    const base = bot.name.replace(/[^A-Za-z0-9_-]/g, '_') || 'bot'
    return { fileName: `${base}-fluxer-avatar.${extension}`, dataUri: bot.avatar.dataUri }
  }

  private async identitySyncNow(): Promise<FluxerState> {
    await this.syncIdentity(true)
    return this.snapshot()
  }

  /**
   * `config.save` over /setup: like the panel's, except that it refuses any input that carries
   * ownerUsers or dmAllowedUsers, whatever their value. A shell on this host may be an agent a
   * stranger talked into running commands, so owners join only through the owner code sent from
   * Fluxer, and owners and DM users are removed in the Fluxer panel or with `plugin.reset`.
   */
  private async saveSetupConfig(input: Partial<FluxerConfig>): Promise<FluxerState> {
    for (const key of ['ownerUsers', 'dmAllowedUsers'] as const) {
      if (input && typeof input === 'object' && Object.hasOwn(input, key)) {
        throw hostCode(
          'invalid_params',
          `/setup cannot change ${key}; leave it out of config.save. Owners pair by sending the owner code to the bot; owners and DM users are added or removed in the Fluxer panel in Orca.`
        )
      }
    }
    // Checked inside the write, against the settings it is written over, not against those from
    // before an earlier write lands.
    return this.saveConfig(input, (current) => {
      // Validate first: a list the sanitizer would drop entries from must not pass as a narrowing.
      this.validateConfig({ ...current, ...input })
      this.assertTightens(input, current)
    })
  }

  /**
   * /setup may narrow who can wake the bot but not widen it, for the same reason it cannot touch
   * owners: loosening happens in the Fluxer panel, or through the access tool with an owner's ✅.
   * What counts as widening is `widenedSettings`; /setup enforces it for these four settings only
   * (on a server without a panel it may still open allowedChannels).
   */
  private assertTightens(input: Partial<FluxerConfig>, config: FluxerConfig): void {
    const changes = (typeof input === 'object' && input !== null ? input : {}) as Partial<FluxerConfig>
    const current = accessOf(config)
    const next: AccessSettings = { ...current }
    for (const key of ['allowedUsers', 'allowedRoles', 'blockedUsers'] as const) {
      if (Object.hasOwn(changes, key)) next[key] = idList(changes[key])
    }
    if (Object.hasOwn(changes, 'onlyInThreads') && changes.onlyInThreads === false) next.onlyInThreads = false
    const widened = widenedSettings(current, next).find((key) =>
      ['onlyInThreads', 'blockedUsers', 'allowedUsers', 'allowedRoles'].includes(key)
    )
    if (widened) {
      throw hostCode('invalid_params', `/setup can only narrow ${widened}; widen it in the Fluxer panel in Orca.`)
    }
  }

  /** One write at a time, and the config in memory changes only once it is stored. */
  private writeConfig(build: (current: FluxerConfig) => FluxerConfig): Promise<void> {
    const write = this.writes.then(async () => {
      const next = build(this.config)
      await this.orca.storage.set(KEY.config, next)
      this.config = next
    })
    this.writes = write.catch(() => undefined)
    return write
  }

  /** `check` sees the settings `input` is written over, and throws to refuse it. */
  private async saveConfig(input: Partial<FluxerConfig>, check?: (current: FluxerConfig) => void): Promise<FluxerState> {
    let previous = this.config
    await this.writeConfig((current) => {
      check?.(current)
      previous = current
      return this.validateConfig({ ...current, ...input })
    })
    const next = this.config
    if (next.serverUrl !== previous.serverUrl) this.access.clear()
    if (next.serverUrl !== previous.serverUrl && this.token) {
      void this.connect()
    } else if (next.orcaBot !== previous.orcaBot || next.avatarPath !== previous.avatarPath) {
      this.identity.fingerprint = null
      void this.syncIdentity()
    }
    this.publish()
    return this.snapshot()
  }

  private async setToken(raw: unknown): Promise<FluxerState> {
    const token = String(raw ?? '').trim().replace(/^Bot\s+/i, '')
    if (token === '' || token.length > 512 || /\s/.test(token)) {
      throw hostCode('invalid_params', 'Paste the bot token exactly as Fluxer shows it')
    }
    if (this.protection === 'unavailable') {
      throw hostCode(
        'unavailable',
        'This computer has no OS key store for plugin secrets, so the token cannot be kept safely'
      )
    }
    await this.orca.secrets.set(KEY.token, token)
    this.access.clear()
    this.token = token
    void this.connect()
    return this.snapshot()
  }

  private async clearToken(): Promise<FluxerState> {
    await this.orca.secrets.delete(KEY.token)
    this.token = null
    this.access.clear()
    this.disconnect()
    this.setConnection('no-token', null)
    return this.snapshot()
  }

  private async setWebhookSecret(raw: unknown): Promise<FluxerState> {
    const secret = String(raw ?? '').trim()
    if (secret === '') {
      await this.orca.secrets.delete(KEY.webhookSecret)
      this.webhookSecret = null
    } else {
      if (!/^whsec_[A-Za-z0-9+/=]{16,}$/.test(secret)) {
        throw hostCode('invalid_params', 'A signing secret starts with whsec_')
      }
      if (this.protection === 'unavailable') {
        throw hostCode(
          'unavailable',
          'This computer has no OS key store for plugin secrets, so the signing secret cannot be kept safely'
        )
      }
      await this.orca.secrets.set(KEY.webhookSecret, secret)
      this.webhookSecret = secret
    }
    this.publish()
    return this.snapshot()
  }

  private pairingNew(): FluxerState {
    this.newPairing()
    this.publish()
    return this.snapshot()
  }

  private async restartConnection(): Promise<FluxerState> {
    await this.ensureMcp()
    void this.connect()
    return this.snapshot()
  }

  private async revokeAll(): Promise<FluxerState> {
    if (this.mcp?.oauth) {
      await this.mcp.oauth.revokeAll()
    } else {
      this.oauthState = emptyOAuthState()
      await this.orca.storage.set(KEY.oauth, this.oauthState as unknown as Parameters<OrcaWorkerApi['storage']['set']>[1])
    }
    this.publish()
    return this.snapshot()
  }

  private async listWorkspaces(): Promise<{ workspaces: WorkspaceChoice[] }> {
    const result = await this.orca.host.call('workspace.list', {})
    const workspaces: WorkspaceChoice[] = result.workspaces
      .filter((workspace) => workspace.hostId === 'local' || workspace.hostId === null)
      .map((workspace) => ({ id: workspace.id, name: workspace.name, project: workspace.project ?? null }))
    return { workspaces }
  }

  private async approveSignIn(raw: unknown): Promise<{ redirect: string }> {
    const oauth = this.mcp?.oauth
    if (!oauth) {
      throw hostCode('unavailable', this.mcpError ?? 'The MCP server is not running')
    }
    const outcome = await oauth.approve(String(raw ?? ''))
    if ('error' in outcome) {
      throw hostCode('invalid_params', outcome.error)
    }
    return outcome
  }

  private setupCodeFile(): string {
    return join(runtime.setupDir, SETUP_CODE_FILE)
  }

  /**
   * Makes a setup code and writes it to `<setupDir>/setup-code` (directory 0700, file 0600), so only
   * the OS user Orca runs as can read it; the reply says where, never what. It is not logged: an
   * agent that can read the plugin log must not be able to drive /setup with it.
   */
  private async newSetupCode(): Promise<HttpAnswer> {
    const now = runtime.clock.now()
    if (this.setup && now - this.setup.createdAt < SETUP_CODE_COOLDOWN_MS) {
      return { status: 429, json: { error: 'A setup code was just made; ask again in a few seconds' } }
    }
    const code = randomCode()
    const expiresAt = now + SETUP_TTL_MS
    const dir = runtime.setupDir
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
      // Remove first, so the new file is created with 0600 rather than keeping an old file's mode.
      await rm(this.setupCodeFile(), { force: true })
      await writeFile(this.setupCodeFile(), `${code.slice(0, 4)}-${code.slice(4)}\n`, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      this.orca.log(`setup: could not write the setup code file: ${describe(error)}`)
      return { status: 500, json: { error: 'Could not write the setup code file; see the plugin log' } }
    }
    this.setup = { code, createdAt: now, expiresAt, failures: 0 }
    if (this.setupExpiryTimer !== null) runtime.timers.clearTimeout(this.setupExpiryTimer)
    this.setupExpiryTimer = runtime.timers.setTimeout(() => {
      this.setupExpiryTimer = null
      if (this.setup?.code === code) {
        void this.voidSetupCode()
      }
    }, SETUP_TTL_MS)
    this.orca.log(`setup: a new setup code was written to ${this.setupCodeFile()} (one use, valid 10 minutes)`)
    return { status: 200, json: { ok: true, file: this.setupCodeFile(), expiresAt } }
  }

  /** Forgets the setup code and deletes its file. */
  private async voidSetupCode(): Promise<void> {
    this.setup = null
    if (this.setupExpiryTimer !== null) {
      runtime.timers.clearTimeout(this.setupExpiryTimer)
      this.setupExpiryTimer = null
    }
    try {
      await rm(this.setupCodeFile(), { force: true })
    } catch (error) {
      this.orca.log(`setup: could not delete the setup code file: ${describe(error)}`)
    }
  }

  /**
   * Who may run a /setup action: the holder of the setup code, once, or of the setup session that
   * use returned. The code is single use: its first good use deletes it and its file and answers
   * with a session (header `fluxer-setup-session`) that lasts while it is used at least every
   * 10 minutes. Null when the request may go on; otherwise the refusal.
   */
  private async checkSetupAccess(request: Record<string, unknown>): Promise<{ refused: HttpAnswer } | { session: string | null }> {
    const now = runtime.clock.now()
    const sentSession = typeof request.session === 'string' ? request.session : ''
    if (sentSession !== '') {
      const held = this.setupSession
      if (held && held.expiresAt >= now && safeEqual(grantKey(sentSession), held.key)) {
        held.expiresAt = now + SETUP_TTL_MS
        return { session: null }
      }
      return { refused: { status: 401, json: { error: 'The setup session has ended. Make a new setup code with POST /setup/code.' } } }
    }
    const setup = this.setup
    if (!setup || setup.expiresAt < now) {
      if (setup) await this.voidSetupCode()
      return { refused: { status: 401, json: { error: 'No valid setup code. Make one with POST /setup/code.' } } }
    }
    const typed = String(request.code ?? '').replace(/[\s-]/g, '').toUpperCase()
    if (!safeEqual(typed, setup.code)) {
      setup.failures += 1
      if (setup.failures >= MAX_SETUP_FAILURES) {
        await this.voidSetupCode()
        this.orca.log('setup: too many wrong codes; the setup code is void')
      }
      return { refused: { status: 401, json: { error: 'Wrong setup code' } } }
    }
    await this.voidSetupCode()
    const session = randomBytes(24).toString('base64url')
    this.setupSession = { key: grantKey(session), expiresAt: now + SETUP_TTL_MS }
    return { session }
  }

  private async runSetup(body: unknown): Promise<HttpAnswer> {
    const request = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
    const access = await this.checkSetupAccess(request)
    if ('refused' in access) {
      return access.refused
    }
    const headers = access.session ? { 'fluxer-setup-session': access.session } : undefined
    const answer = await this.runSetupAction(request)
    return headers ? { ...answer, headers } : answer
  }

  private async runSetupAction(request: Record<string, unknown>): Promise<HttpAnswer> {
    const action = String(request.action ?? '')
    const actions = this.actions()
    if (!(action in actions)) {
      return { status: 400, json: { error: `Unknown action. One of: ${Object.keys(actions).join(', ')}` } }
    }
    const input = (typeof request.input === 'object' && request.input !== null ? request.input : {}) as Record<
      string,
      unknown
    >
    try {
      const result = await actions[action as SetupAction](input)
      this.orca.log(`setup: ${action} done`)
      return { status: 200, json: result }
    } catch (error) {
      // Messages are written here and never quote the input, so no secret reaches the log.
      const message = describe(error)
      this.orca.log(`setup: ${action} failed: ${message}`)
      return { status: 400, json: { error: message } }
    }
  }

  private validateConfig(raw: FluxerConfig): FluxerConfig {
    const serverUrl = normalizeServerUrl(String(raw.serverUrl ?? ''))
    if (serverUrl === null) {
      throw hostCode('invalid_params', 'The server address must be an http(s) URL, such as https://fluxer.com')
    }
    if (raw.webhookUrl && !isValidWebhookUrl(String(raw.webhookUrl))) {
      throw hostCode('invalid_params', 'The webhook URL must be https')
    }
    // Refuse what sanitizeConfig would silently drop: a dropped id can leave access open.
    for (const key of ['allowedChannels', 'dmAllowedUsers', 'ownerUsers', 'allowedUsers', 'allowedRoles', 'blockedUsers'] as const) {
      const list: unknown = raw[key]
      if (list === undefined) continue
      const what = key === 'allowedChannels' ? 'Channel' : key === 'allowedRoles' ? 'Role' : 'User'
      if (!Array.isArray(list)) {
        throw hostCode('invalid_params', `${key} is a list of ids`)
      }
      if (list.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))) {
        throw hostCode('invalid_params', `${what} ids are digits only, sent as text`)
      }
      if (new Set(list).size > MAX_IDS) {
        throw hostCode('invalid_params', `${key} holds at most ${MAX_IDS} ids`)
      }
    }
    for (const key of ['respondToDMs', 'ignoreBots', 'onlyInThreads', 'reactions'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
        throw hostCode('invalid_params', `${key} is true or false`)
      }
    }
    if (raw.applicationId && !ID_PATTERN.test(String(raw.applicationId))) {
      throw hostCode('invalid_params', 'The application id is digits only')
    }
    return sanitizeConfig({ ...raw, serverUrl })
  }

  private snapshot(): FluxerState {
    const pairing = this.pairing && this.pairing.expiresAt > runtime.clock.now() ? this.pairing : null
    const bot = this.botUser
    return {
      config: this.config,
      hasToken: this.token !== null,
      hasWebhookSecret: this.webhookSecret !== null,
      secretsProtection: this.protection,
      connection: {
        state: this.connection.state,
        detail: this.connection.detail,
        bot: bot ? bot.username : null
      },
      mcp: {
        url: `http://127.0.0.1:${this.mcp?.port || runtime.port}/mcp`,
        listening: this.mcp !== null,
        error: this.mcpError,
        pairingCode: pairing ? `${pairing.code.slice(0, 4)}-${pairing.code.slice(4)}` : null,
        pairingExpiresAt: pairing?.expiresAt ?? null,
        clients: Object.keys(this.oauthState?.clients ?? {}).length
      },
      lastWake: this.lastWake,
      pendingReplies: this.pending.size,
      followedThreads: this.followed.size,
      automationPrompt: `${REPLY_INSTRUCTIONS}\nThe webhook body is the Fluxer event as JSON.`,
      identity: this.identity.state,
      owner: this.ownerState(),
      invite: this.inviteState()
    }
  }

  private publish(): void {
    if (this.stopped) {
      return
    }
    try {
      this.orca.panels.post('state.changed', this.snapshot())
    } catch (error) {
      this.orca.log(`panel post: ${describe(error)}`)
    }
    void this.updateStatusBar()
  }

  private async updateStatusBar(): Promise<void> {
    const state = this.connection.state
    const tone =
      state === 'ready'
        ? 'success'
        : state === 'failed' || this.mcpError
          ? 'danger'
          : state === 'no-token'
            ? 'neutral'
            : 'warning'
    const bot = this.botUser ? `@${this.botUser.username}` : null
    const tooltip =
      state === 'ready'
        ? `Fluxer: connected as ${bot ?? 'the bot'}`
        : state === 'no-token'
          ? 'Fluxer: no bot token yet'
          : `Fluxer: ${state}${this.connection.detail ? ` (${this.connection.detail})` : ''}`
    const key = `${tone}|${tooltip}|${this.mcpError ?? ''}`
    if (key === this.lastStatusKey) {
      return
    }
    this.lastStatusKey = key
    try {
      await this.orca.host.call('statusBar.update', {
        id: 'status',
        text: 'Fluxer',
        icon: 'plug',
        tone,
        tooltip: this.mcpError ? `${tooltip}. ${this.mcpError}` : tooltip
      })
    } catch {
      // Not in the desktop app, or the item is hidden; nothing to show.
    }
  }

  private async readProtection(): Promise<FluxerState['secretsProtection']> {
    try {
      const result = await this.orca.host.call('secrets.protection', {})
      return result.status
    } catch {
      return 'unknown'
    }
  }

  private async safeSecret(key: string): Promise<string | null> {
    try {
      return await this.orca.secrets.get(key)
    } catch (error) {
      this.orca.log(`reading secret ${key}: ${describe(error)}`)
      return null
    }
  }

  private async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      // Notifications are a courtesy.
    }
  }
}

function randomCode(): string {
  let code = ''
  for (let index = 0; index < 8; index += 1) {
    code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]
  }
  return code
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let current: FluxerPlugin | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  current = new FluxerPlugin(orca)
  await current.start()
}

export async function deactivate(): Promise<void> {
  const plugin = current
  current = null
  await plugin?.stop()
}
