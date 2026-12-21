// Settings for the Fluxer bot: server, token, how a message wakes an agent, and MCP sign-in.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Heading,
  Input,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { FluxerConfig, FluxerState, IdentityGuild, OwnerClaim, WorkspaceChoice } from './protocol'

const AGENTS = ['claude', 'codex', 'gemini', 'opencode', 'copilot', 'cursor', 'droid', 'kimi', 'qwen-code', 'grok', 'kiro', 'pi']

const state = atom<FluxerState | null>(null)
const error = atom<string | null>(null)
const workspaces = atom<WorkspaceChoice[] | null>(null)
const serverDraft = atom<string | null>(null)
const tokenDraft = atom('')
const webhookDraft = atom<string | null>(null)
const secretDraft = atom('')
const channelsDraft = atom<string | null>(null)
const dmUsersDraft = atom<string | null>(null)
const askerDrafts = {
  allowedUsers: atom<string | null>(null),
  allowedRoles: atom<string | null>(null),
  blockedUsers: atom<string | null>(null)
}
const instructionsDraft = atom<string | null>(null)
const orcaBotDraft = atom<string | null>(null)
const avatarPathDraft = atom<string | null>(null)
const ownerClaim = atom<OwnerClaim | null>(null)

async function run(action: () => Promise<FluxerState>): Promise<boolean> {
  try {
    set(state, await action())
    set(error, null)
    return true
  } catch (failure) {
    set(error, failure instanceof Error ? failure.message : String(failure))
    return false
  }
}

function save(patch: Partial<FluxerConfig>): Promise<boolean> {
  return run(() => plugin.request('config.save', patch))
}

function ids(value: string): string[] {
  return value.split(/[\s,]+/).filter((id) => id !== '')
}

async function loadWorkspaces(): Promise<void> {
  try {
    const answer = await plugin.request('workspaces.list')
    set(workspaces, answer.workspaces)
  } catch (failure) {
    set(error, failure instanceof Error ? failure.message : String(failure))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('state.changed', (next) => set(state, next)))
  void run(() => plugin.request('state.get')).then(() => {
    if (read(state)?.config.trigger === 'agent') {
      void loadWorkspaces()
    }
  })
}

const STATUS: Record<FluxerState['connection']['state'], { label: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }> = {
  'no-token': { label: 'No token', tone: 'neutral' },
  discovering: { label: 'Finding server', tone: 'warning' },
  connecting: { label: 'Connecting', tone: 'warning' },
  identifying: { label: 'Signing in', tone: 'warning' },
  resuming: { label: 'Resuming', tone: 'warning' },
  ready: { label: 'Connected', tone: 'success' },
  reconnecting: { label: 'Reconnecting', tone: 'warning' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' }
}

function ConnectionCard({ current }: { current: FluxerState }) {
  const status = STATUS[current.connection.state]
  return (
    <Card title="Connection" description="The bot account this plugin signs in as.">
      <Stack gap="sm">
        <Row justify="between">
          <Text>{current.connection.bot ? `@${current.connection.bot}` : 'Bot'}</Text>
          <Badge tone={status.tone}>{status.label}</Badge>
        </Row>
        {current.connection.detail ? (
          <Text size="xs" tone={current.connection.state === 'failed' ? 'danger' : undefined} muted={current.connection.state !== 'failed'}>
            {current.connection.detail}
          </Text>
        ) : null}
        <Input
          label="Server address"
          value={read(serverDraft) ?? current.config.serverUrl}
          placeholder="https://fluxer.com"
          onChange={(value) => set(serverDraft, value)}
          onSubmit={(value) => void save({ serverUrl: value }).then((ok) => ok && set(serverDraft, null))}
        />
        <Text size="xs" muted>
          The official instance is https://fluxer.com. For your own server, enter its address; the plugin reads /.well-known/fluxer there.
        </Text>
        <Input
          label={current.hasToken ? 'Bot token (saved; paste to replace)' : 'Bot token'}
          type="password"
          value={read(tokenDraft)}
          placeholder={current.hasToken ? '••••••••' : 'Paste the token from the bot settings'}
          disabled={current.secretsProtection === 'unavailable'}
          onChange={(value) => set(tokenDraft, value)}
        />
        <Row gap="xs" wrap>
          <Button
            disabled={read(tokenDraft).trim() === ''}
            onPress={() =>
              void run(() => plugin.request('token.set', { token: read(tokenDraft) })).then(
                (ok) => ok && set(tokenDraft, '')
              )
            }
          >
            Save token
          </Button>
          {read(serverDraft) !== null ? (
            <Button
              variant="outline"
              onPress={() => void save({ serverUrl: read(serverDraft) ?? '' }).then((ok) => ok && set(serverDraft, null))}
            >
              Save address
            </Button>
          ) : null}
          {current.hasToken ? (
            <Button variant="ghost" icon="refresh" onPress={() => void run(() => plugin.request('connection.restart'))}>
              Reconnect
            </Button>
          ) : null}
          {current.hasToken ? (
            <Button variant="ghost" tone="danger" onPress={() => void run(() => plugin.request('token.clear'))}>
              Remove token
            </Button>
          ) : null}
        </Row>
        <Text size="xs" muted>
          The token is kept in Orca's plugin secrets (OS key store), never in a plain file.
        </Text>
      </Stack>
    </Card>
  )
}

function WebhookSettings({ current }: { current: FluxerState }) {
  return (
    <Stack gap="sm">
      <Callout tone="warning" title="Needs Orca Cloud">
        The webhook.call trigger runs through Orca Cloud: you must be signed in to Orca, and each request body (the Fluxer message and its author) is kept in the cloud for 7 days. Choose “Start an agent on this computer” to keep messages off the cloud.
      </Callout>
      <Input
        label="Automation webhook URL"
        value={read(webhookDraft) ?? current.config.webhookUrl}
        placeholder="https://…"
        onChange={(value) => set(webhookDraft, value)}
        onSubmit={(value) => void save({ webhookUrl: value.trim() }).then((ok) => ok && set(webhookDraft, null))}
      />
      {read(webhookDraft) !== null ? (
        <Button onPress={() => void save({ webhookUrl: (read(webhookDraft) ?? '').trim() }).then((ok) => ok && set(webhookDraft, null))}>
          Save webhook URL
        </Button>
      ) : null}
      <Text size="xs" muted>
        Create a bot automation with the webhook.call trigger in Orca, copy the URL from its card and paste it here.
      </Text>
      <Input
        label={current.hasWebhookSecret ? 'Signing secret (saved; paste to replace)' : 'Signing secret (optional)'}
        type="password"
        value={read(secretDraft)}
        placeholder="whsec_…"
        onChange={(value) => set(secretDraft, value)}
      />
      <Row gap="xs">
        <Button
          variant="outline"
          disabled={read(secretDraft).trim() === ''}
          onPress={() =>
            void run(() => plugin.request('webhookSecret.set', { secret: read(secretDraft) })).then(
              (ok) => ok && set(secretDraft, '')
            )
          }
        >
          Save secret
        </Button>
        {current.hasWebhookSecret ? (
          <Button variant="ghost" tone="danger" onPress={() => void run(() => plugin.request('webhookSecret.set', { secret: '' }))}>
            Remove secret
          </Button>
        ) : null}
      </Row>
      <Text size="sm" weight="medium">
        Instructions for the automation
      </Text>
      <Code block>{current.automationPrompt}</Code>
    </Stack>
  )
}

function AgentSettings({ current }: { current: FluxerState }) {
  const choices = read(workspaces)
  const options = (choices ?? []).map((workspace) => ({
    value: workspace.id,
    label: workspace.project ? `${workspace.project} / ${workspace.name}` : workspace.name
  }))
  if (current.config.workspaceId && !options.some((option) => option.value === current.config.workspaceId)) {
    options.unshift({ value: current.config.workspaceId, label: current.config.workspaceId })
  }
  return (
    <Stack gap="sm">
      <Text size="xs" muted>
        Each message starts a new agent in the workspace you pick. Nothing goes through the cloud. It is a plain agent, not an Orca bot with its own memory.
      </Text>
      <Row gap="xs" align="end">
        <Select
          label="Workspace"
          value={current.config.workspaceId}
          placeholder={choices === null ? 'Load workspaces' : 'Pick a workspace'}
          options={options}
          onChange={(value) => void save({ workspaceId: value })}
        />
        <Button variant="ghost" icon="refresh" onPress={() => void loadWorkspaces()}>
          Load
        </Button>
      </Row>
      <Select
        label="Agent"
        value={current.config.agent}
        options={AGENTS.map((agent) => ({ value: agent, label: agent }))}
        onChange={(value) => void save({ agent: value })}
      />
      <Textarea
        label="Extra instructions (optional)"
        rows={3}
        value={read(instructionsDraft) ?? current.config.extraInstructions}
        placeholder="Answer in the language of the question."
        onChange={(value) => set(instructionsDraft, value)}
        onSubmit={(value) => void save({ extraInstructions: value }).then((ok) => ok && set(instructionsDraft, null))}
      />
      {read(instructionsDraft) !== null ? (
        <Button
          variant="outline"
          onPress={() => void save({ extraInstructions: read(instructionsDraft) ?? '' }).then((ok) => ok && set(instructionsDraft, null))}
        >
          Save instructions
        </Button>
      ) : null}
    </Stack>
  )
}

function AskerInput({ field, label, current }: { field: keyof typeof askerDrafts; label: string; current: FluxerState }) {
  const draft = askerDrafts[field]
  const value = read(draft) ?? current.config[field].join(', ')
  return (
    <Stack gap="sm">
      <Input
        label={label}
        value={value}
        placeholder="123456789012345678, …"
        onChange={(text) => set(draft, text)}
        onSubmit={(text) => void save({ [field]: ids(text) }).then((ok) => ok && set(draft, null))}
      />
      {read(draft) !== null ? (
        <Button variant="outline" onPress={() => void save({ [field]: ids(read(draft) ?? '') }).then((ok) => ok && set(draft, null))}>
          Save
        </Button>
      ) : null}
    </Stack>
  )
}

function TriggerCard({ current }: { current: FluxerState }) {
  const config = current.config
  const channels = read(channelsDraft) ?? config.allowedChannels.join(', ')
  const dmUsers = read(dmUsersDraft) ?? config.dmAllowedUsers.join(', ')
  return (
    <Card title="Wake an agent" description="Mentions of the bot, DMs, replies to it and threads it follows.">
      <Stack gap="md">
        <RadioGroup
          label="How"
          value={config.trigger}
          options={[
            {
              value: 'webhook',
              label: 'Orca bot automation (webhook.call)',
              description: 'Wakes your Orca bot. Needs an Orca Cloud session; message bodies are kept in the cloud for 7 days.'
            },
            {
              value: 'agent',
              label: 'Start an agent on this computer (agent.launch)',
              description: 'Sends nothing to the cloud, but starts a plain agent in a workspace instead of your bot.'
            }
          ]}
          onChange={(value) => {
            void save({ trigger: value === 'agent' ? 'agent' : 'webhook' })
            if (value === 'agent' && read(workspaces) === null) {
              void loadWorkspaces()
            }
          }}
        />
        {config.trigger === 'webhook' ? <WebhookSettings current={current} /> : <AgentSettings current={current} />}
        <Switch label="Answer direct messages" checked={config.respondToDMs} onChange={(value) => void save({ respondToDMs: value })} />
        <Switch label="Ignore other bots and webhooks" checked={config.ignoreBots} onChange={(value) => void save({ ignoreBots: value })} />
        <Switch label="React 👀 when handed on, ✅ when answered" checked={config.reactions} onChange={(value) => void save({ reactions: value })} />
        <Input
          label="Only these channels (ids, comma separated; empty: all)"
          value={channels}
          placeholder="123456789012345678, …"
          onChange={(value) => set(channelsDraft, value)}
          onSubmit={(value) =>
            void save({ allowedChannels: ids(value) }).then(
              (ok) => ok && set(channelsDraft, null)
            )
          }
        />
        {read(channelsDraft) !== null ? (
          <Button
            variant="outline"
            onPress={() =>
              void save({ allowedChannels: ids(read(channelsDraft) ?? '') }).then(
                (ok) => ok && set(channelsDraft, null)
              )
            }
          >
            Save channels
          </Button>
        ) : null}
        <Input
          label="Answer DMs only from these users (ids, comma separated; empty: only owners)"
          value={dmUsers}
          placeholder="123456789012345678, …"
          disabled={!config.respondToDMs}
          onChange={(value) => set(dmUsersDraft, value)}
          onSubmit={(value) => void save({ dmAllowedUsers: ids(value) }).then((ok) => ok && set(dmUsersDraft, null))}
        />
        {read(dmUsersDraft) !== null ? (
          <Button
            variant="outline"
            onPress={() => void save({ dmAllowedUsers: ids(read(dmUsersDraft) ?? '') }).then((ok) => ok && set(dmUsersDraft, null))}
          >
            Save DM users
          </Button>
        ) : null}
        <Switch
          label="In channels, wake only inside threads"
          checked={config.onlyInThreads}
          onChange={(value) => void save({ onlyInThreads: value })}
        />
        <AskerInput field="allowedUsers" label="Who can ask: these users (ids; empty with no roles: everyone; owners always can)" current={current} />
        <AskerInput field="allowedRoles" label="Who can ask: members with these roles (role ids; empty: any role)" current={current} />
        <AskerInput field="blockedUsers" label="Never answer these users (ids, in channels and DMs)" current={current} />
        {current.lastWake ? (
          <Text size="xs" muted={current.lastWake.ok} tone={current.lastWake.ok ? undefined : 'danger'}>
            Last: {current.lastWake.kind} from {current.lastWake.author} at {new Date(current.lastWake.at).toLocaleTimeString()}
            {current.lastWake.ok ? ' — handed on' : ` — ${current.lastWake.error ?? 'failed'}`}
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

const NICK_TEXT: Record<IdentityGuild['nick'], string> = {
  applied: 'name set',
  'no-permission': 'name: no permission (CHANGE_NICKNAME)',
  unverified: 'name: could not verify',
  error: 'name: failed',
  unchanged: 'name unchanged'
}

const AVATAR_TEXT: Record<IdentityGuild['avatar'], string> = {
  applied: 'avatar set',
  'feature-off': 'avatar: per-server profiles are off on this instance',
  unverified: 'avatar: could not verify',
  error: 'avatar: failed',
  unchanged: 'avatar unchanged',
  none: 'no avatar to sync'
}

function IdentityCard({ current }: { current: FluxerState }) {
  const identity = current.identity
  const config = current.config
  const orcaBot = read(orcaBotDraft) ?? config.orcaBot
  const avatarPath = read(avatarPathDraft) ?? config.avatarPath
  return (
    <Card title="Bot name and avatar" description="Give the Fluxer bot the name and avatar of an Orca bot on this computer.">
      <Stack gap="sm">
        <Input
          label="Orca bot (name or id; empty: no sync)"
          value={orcaBot}
          placeholder="Hoshi"
          onChange={(value) => set(orcaBotDraft, value)}
          onSubmit={(value) => void save({ orcaBot: value.trim() }).then((ok) => ok && set(orcaBotDraft, null))}
        />
        <Input
          label="Avatar file instead (PNG or JPEG path; overrides the Orca bot's avatar.png)"
          value={avatarPath}
          placeholder="/home/me/avatar.png"
          onChange={(value) => set(avatarPathDraft, value)}
          onSubmit={(value) => void save({ avatarPath: value.trim() }).then((ok) => ok && set(avatarPathDraft, null))}
        />
        {read(orcaBotDraft) !== null || read(avatarPathDraft) !== null ? (
          <Button
            variant="outline"
            onPress={() =>
              void save({ orcaBot: orcaBot.trim(), avatarPath: avatarPath.trim() }).then((ok) => {
                if (ok) {
                  set(orcaBotDraft, null)
                  set(avatarPathDraft, null)
                }
              })
            }
          >
            Save
          </Button>
        ) : null}
        {identity.targetName ? (
          <Text size="sm">
            Target: {identity.targetName} · avatar from {identity.avatarSource}
            {identity.accountNameMatches === false ? ' · the account name differs' : ''}
          </Text>
        ) : null}
        {identity.avatarNote ? (
          <Text size="xs" muted>
            {identity.avatarNote}
          </Text>
        ) : null}
        {identity.error ? (
          <Callout tone="danger" title="Sync did not finish">
            {identity.error}
            {identity.retryAt ? ` Next try at ${new Date(identity.retryAt).toLocaleTimeString()}.` : ''}
          </Callout>
        ) : null}
        {identity.guilds.map((guild) => (
          <Text key={guild.guildId} size="xs" tone={guild.nick === 'applied' || guild.nick === 'unchanged' ? undefined : 'warning'}>
            {guild.guildName}: {NICK_TEXT[guild.nick]}, {AVATAR_TEXT[guild.avatar]}
            {guild.detail ? ` (${guild.detail})` : ''}
          </Text>
        ))}
        {config.orcaBot ? (
          <Text size="xs" muted>
            {identity.manualStep}
          </Text>
        ) : null}
        <Row gap="xs" justify="between">
          <Text size="xs" muted>
            {identity.status === 'syncing'
              ? 'Syncing…'
              : identity.syncedAt
                ? `Synced ${new Date(identity.syncedAt).toLocaleTimeString()}`
                : 'Not synced yet'}
          </Text>
          <Button
            variant="outline"
            icon="refresh"
            disabled={!config.orcaBot || identity.status === 'syncing'}
            onPress={() => void run(() => plugin.request('identity.sync'))}
          >
            Sync now
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

async function claimOwner(): Promise<void> {
  try {
    set(ownerClaim, await plugin.request('owner.claim'))
    set(error, null)
    await run(() => plugin.request('state.get'))
  } catch (failure) {
    set(error, failure instanceof Error ? failure.message : String(failure))
  }
}

function OwnerCard({ current }: { current: FluxerState }) {
  const owner = current.owner
  const invite = current.invite
  const claim = read(ownerClaim)
  const showCode = claim !== null && owner.claimPending && claim.expiresAt === owner.claimExpiresAt
  return (
    <Card title="Servers and owner" description="Add the bot to a server, and pair yourself as its owner for the admin tools.">
      <Stack gap="sm">
        {invite.url ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              Invite link (permissions {invite.permissions}):
            </Text>
            <Code block>{invite.url}</Code>
          </Stack>
        ) : (
          <Text size="xs" muted>
            {invite.error ?? 'The invite link appears once the bot is connected.'}
          </Text>
        )}
        <Text size="sm">
          {owner.users.length > 0
            ? `Owner: ${owner.users.map((user) => user.name ?? user.id).join(', ')}`
            : 'No owner yet: the admin tools are off.'}
        </Text>
        {showCode ? (
          <Row justify="between">
            <Code>{claim.code}</Code>
            <Text size="xs" muted>
              DM only this code to the bot within 10 minutes. A channel message with it cancels the code.
            </Text>
          </Row>
        ) : null}
        {owner.claimEnded === 'exposed' ? (
          <Callout tone="warning" title="Owner code cancelled">
            The code appeared in a channel message, so anyone there could have used it. Make a new code and DM it to the bot.
          </Callout>
        ) : null}
        <Row gap="xs">
          <Button variant="outline" disabled={current.connection.state !== 'ready'} onPress={() => void claimOwner()}>
            {owner.users.length > 0 ? 'Pair another owner' : 'Pair the owner'}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function McpCard({ current }: { current: FluxerState }) {
  const mcp = current.mcp
  return (
    <Card title="Agent access (MCP)" description="Agents use the fluxer_* tools through this local server.">
      <Stack gap="sm">
        <Code block>{mcp.url}</Code>
        {mcp.error ? (
          <Callout tone="danger" title="MCP server is not running">
            {mcp.error}
          </Callout>
        ) : !mcp.listening ? (
          <Text size="xs" muted>
            Starting…
          </Text>
        ) : null}
        <Text size="xs" muted>
          Orca adds this server to its MCP list as “fluxer”. When you sign it in under Settings → MCP servers, a browser page asks for a pairing code: create one here.
        </Text>
        {mcp.pairingCode ? (
          <Row justify="between">
            <Code>{mcp.pairingCode}</Code>
            <Text size="xs" muted>
              Valid for 10 minutes, once.
            </Text>
          </Row>
        ) : null}
        <Row gap="xs" wrap>
          <Button variant="outline" disabled={!mcp.listening} onPress={() => void run(() => plugin.request('pairing.new'))}>
            {mcp.pairingCode ? 'New pairing code' : 'Create pairing code'}
          </Button>
          {mcp.clients > 0 ? (
            <Button variant="ghost" tone="danger" onPress={() => void run(() => plugin.request('mcp.revokeAll'))}>
              Sign out {mcp.clients === 1 ? '1 client' : `${mcp.clients} clients`}
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const current = read(state)
  const problem = read(error)
  if (!current) {
    return problem ? (
      <Callout tone="danger" title="The Fluxer worker did not answer">
        {problem}
      </Callout>
    ) : (
      <Text muted>Loading…</Text>
    )
  }
  return (
    <Stack gap="md">
      <Heading>Fluxer</Heading>
      {current.secretsProtection === 'unavailable' ? (
        <Callout tone="danger" title="No safe place for the token">
          Orca has no OS key store on this computer, so the plugin cannot save a bot token. Set up the system keyring and restart Orca.
        </Callout>
      ) : null}
      {problem ? (
        <Callout tone="danger" title="Not saved">
          {problem}
        </Callout>
      ) : null}
      <ConnectionCard current={current} />
      <TriggerCard current={current} />
      <OwnerCard current={current} />
      <IdentityCard current={current} />
      <McpCard current={current} />
    </Stack>
  )
}
