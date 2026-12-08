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
  /** 👀 when a message is handed on, ✅ when answered, ⚠️ when the agent failed. */
  reactions: boolean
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
}

/** What `POST /setup` can run: the panel's requests, plus approving an MCP sign-in. */
export type SetupAction = keyof import('orca').PluginRequests | 'oauth.approve'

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
  }
  interface PluginPanelEvents {
    'state.changed': FluxerState
  }
}
