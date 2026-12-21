// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type TriggerPath = 'webhook' | 'agent'

export type FluxerConfig = {
  /** Fluxer server address; the worker discovers its API and gateway from it. */
  serverUrl: string
  trigger: TriggerPath
  /** The Orca automation's webhook.call URL (webhook path). */
  webhookUrl: string
  /** Where `agent.launch` starts the agent (agent path). */
  workspaceId: string
  agent: string
  /** Added to every agent prompt (agent path). */
  extraInstructions: string
  respondToDMs: boolean
  ignoreBots: boolean
  /** When non-empty, only these channel or thread ids wake the bot; DMs always do. */
  allowedChannels: string[]
  /** When non-empty and DMs are on, only DMs from these Fluxer user ids wake the bot. */
  dmAllowedUsers: string[]
  /** Channel messages only: wake the bot only inside threads. Off by default. */
  onlyInThreads: boolean
  /** "Who can ask" in channels: when this or allowedRoles is non-empty, only these users (and owners) or holders of a listed role wake the bot. */
  allowedUsers: string[]
  allowedRoles: string[]
  /** These users never wake the bot, in channels or DMs. */
  blockedUsers: string[]
  /** Fluxer user ids whose wakes may use the admin tools; empty: admin tools are off. */
  ownerUsers: string[]
  /** The Fluxer application id, when `/applications/@me` cannot be read; used for the invite link. */
  applicationId: string
  /** 👀 when a message is handed on, ✅ when answered, ⚠️ when the agent failed. */
  reactions: boolean
  /** The Orca bot (name or id) whose name and avatar the Fluxer bot takes; empty: no sync. */
  orcaBot: string
  /** A PNG or JPEG on this host used as the avatar instead of the Orca bot's (needed for mascots). */
  avatarPath: string
}

export type ConnectionState =
  | 'no-token'
  | 'discovering'
  | 'connecting'
  | 'identifying'
  | 'resuming'
  | 'ready'
  | 'reconnecting'
  | 'stopped'
  | 'failed'

export type LastWake = {
  at: number
  kind: string
  channelId: string
  messageId: string
  author: string
  ok: boolean
  error: string | null
}

export type FluxerState = {
  config: FluxerConfig
  hasToken: boolean
  hasWebhookSecret: boolean
  secretsProtection: 'os-keyring' | 'unavailable' | 'unknown'
  connection: { state: ConnectionState; detail: string | null; bot: string | null }
  mcp: {
    url: string
    listening: boolean
    error: string | null
    pairingCode: string | null
    pairingExpiresAt: number | null
    clients: number
  }
  lastWake: LastWake | null
  pendingReplies: number
  followedThreads: number
  /** What to paste into the Orca automation's instructions (webhook path). */
  automationPrompt: string
  identity: IdentityState
  owner: OwnerState
  invite: InviteState
}

export type OwnerClaimEnd = 'exposed' | 'wrong-tries'

export type OwnerState = {
  users: { id: string; name: string | null }[]
  /** A pairing code is waiting for the installer's DM. */
  claimPending: boolean
  claimExpiresAt: number | null
  /**
   * Why the last code ended without a pairing, while no code waits: 'exposed' when it appeared in
   * a channel message, 'wrong-tries' after too many wrong codes. Null otherwise.
   */
  claimEnded: OwnerClaimEnd | null
  /** The admin tools work only with at least one owner. */
  adminTools: boolean
}

export type InviteState = {
  /** Adds the bot to a server with the permissions it needs; null until the application id is known. */
  url: string | null
  permissions: string
  applicationId: string | null
  error: string | null
}

/** A fresh owner pairing code: DM it to the bot (in a channel others would see it). */
export type OwnerClaim = { code: string; expiresAt: number }

/** What `plugin.reset` removed. */
export type ResetReport = { removed: string[] }

/** Per server: did the nickname and avatar take? Read back with GET after every write. */
export type IdentityGuild = {
  guildId: string
  guildName: string
  nick: 'applied' | 'no-permission' | 'unverified' | 'error' | 'unchanged'
  avatar: 'applied' | 'feature-off' | 'unverified' | 'error' | 'unchanged' | 'none'
  detail: string | null
}

export type IdentityState = {
  /** off: no Orca bot chosen; ok: last sync finished; error: see `error`. */
  status: 'off' | 'syncing' | 'ok' | 'error'
  orcaBot: string | null
  targetName: string | null
  /** Where the avatar comes from: the Orca bot's upload, avatarPath, an Orca mascot (no image), or none. */
  avatarSource: 'upload' | 'path' | 'mascot' | 'none'
  avatarNote: string | null
  /** Where the avatar file is on the plugin's host. */
  avatarFile: string | null
  /** Whether the Fluxer account's own name already equals the target name. */
  accountNameMatches: boolean | null
  /** Bot tokens cannot change the account name and avatar; this says where to do it by hand. */
  manualStep: string
  guilds: IdentityGuild[]
  syncedAt: number | null
  error: string | null
  retryAt: number | null
}

/** What `POST /setup` can run: the panel's requests, plus approving an MCP sign-in. */
export type SetupAction =
  | keyof import('orca').PluginRequests
  | 'oauth.approve'
  | 'identity.avatar'
  | 'owner.status'
  | 'plugin.reset'

/** The avatar file, so a setup command on another machine can save it for the manual step. */
export type IdentityAvatar = { fileName: string; dataUri: string } | null

export type WorkspaceChoice = { id: string; name: string; project: string | null }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: FluxerState }
    'config.save': { input: Partial<FluxerConfig>; output: FluxerState }
    'token.set': { input: { token: string }; output: FluxerState }
    'token.clear': { output: FluxerState }
    /** An empty secret removes it. */
    'webhookSecret.set': { input: { secret: string }; output: FluxerState }
    /** A fresh one-time code for the MCP sign-in page, valid 10 minutes. */
    'pairing.new': { output: FluxerState }
    /** Signs every agent out of the MCP server. */
    'mcp.revokeAll': { output: FluxerState }
    'connection.restart': { output: FluxerState }
    'workspaces.list': { output: { workspaces: WorkspaceChoice[] } }
    /** Reads the Orca bot's name and avatar again and applies them on every Fluxer server. */
    'identity.sync': { output: FluxerState }
    /** A one-time owner code, valid 10 minutes; the first person to DM it to the bot becomes owner. */
    'owner.claim': { output: OwnerClaim }
  }
  interface PluginPanelEvents {
    'state.changed': FluxerState
  }
}
