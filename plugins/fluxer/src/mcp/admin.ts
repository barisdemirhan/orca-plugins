// Server admin tools. They work only for a wake an owner triggered: the plugin hands the agent a
// short-lived grant bound to that message and its author, and every call must bring it back. The
// first call that uses a grant ties it to that MCP session; other sessions cannot use it.
import { FluxerHttpError, type FluxerRest } from '../fluxer/rest'
import type { PermissionName } from '../permissions'
import type { McpTool, ToolResult } from './server'

export type AdminContext = {
  rest(): FluxerRest
  /**
   * Throws a readable error unless `grant` was issued for `eventMessageId`, is still valid, and is
   * unused or was first used by the same MCP session (`session`). Returns the owner it was
   * issued for.
   */
  checkGrant(grant: string, eventMessageId: string, session: string): string
  /** Narrows at once; widening waits for `ownerId`'s ✅ in a DM. */
  changeAccess(ownerId: string, change: Record<string, unknown>): Promise<unknown>
  /** Where invite codes open, such as `https://fluxer.example/invite` (discovery's `invite`). */
  inviteBase(): string
}

const SNOWFLAKE = { type: 'string', pattern: '^[0-9]{1,20}$' }
const ID = /^[0-9]{1,20}$/

const GRANT_PROPERTIES = {
  grant: { type: 'string', description: 'The event\'s admin_grant' },
  event_message_id: { ...SNOWFLAKE, description: 'The event\'s message_id' }
}

/** Fluxer channel types (packages/constants/src/ChannelConstants.ts). */
const CHANNEL_TYPES: Record<string, number> = { text: 0, voice: 2, category: 4 }

function id(args: Record<string, unknown>, key: string, required: true): string
function id(args: Record<string, unknown>, key: string, required?: false): string | undefined
function id(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${key} is required`)
    return undefined
  }
  if (typeof value !== 'string' || !ID.test(value)) {
    throw new Error(`${key} must be a Fluxer id (digits)`)
  }
  return value
}

function text(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > max) {
    throw new Error(`${key} must be text of at most ${max} characters`)
  }
  return value
}

function json(value: unknown): ToolResult {
  return { text: JSON.stringify(value, null, 2) }
}

/** Fluxer's 403 names no permission, so each tool says which one it needs. */
async function needs<T>(permission: PermissionName | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof FluxerHttpError && error.status === 403) {
      throw new Error(
        permission
          ? `Fluxer refused: the bot lacks the ${permission} permission on this server or channel. A server admin can give the bot's role ${permission}.`
          : 'Fluxer refused: the bot cannot see this. Check that it is a member with access to the channel.'
      )
    }
    throw error
  }
}

type AdminTool = Omit<McpTool, 'call' | 'inputSchema'> & {
  properties: Record<string, unknown>
  required: string[]
  run(args: Record<string, unknown>, ownerId: string): Promise<ToolResult>
}

function guarded(context: AdminContext, tool: AdminTool): McpTool {
  return {
    name: tool.name,
    title: tool.title,
    description: `${tool.description} Owner only: pass the admin_grant and message_id of the owner's event.`,
    inputSchema: {
      type: 'object',
      required: ['grant', 'event_message_id', ...tool.required],
      properties: { ...GRANT_PROPERTIES, ...tool.properties }
    },
    annotations: tool.annotations,
    async call(args, _signal, caller) {
      const grant = typeof args.grant === 'string' ? args.grant : ''
      const eventMessageId = typeof args.event_message_id === 'string' ? args.event_message_id : ''
      const ownerId = context.checkGrant(grant, eventMessageId, caller.session)
      return tool.run(args, ownerId)
    }
  }
}

export const ADMIN_TOOL_NAMES = [
  'fluxer_admin_list',
  'fluxer_channel_create',
  'fluxer_channel_edit',
  'fluxer_role_set',
  'fluxer_pin',
  'fluxer_message_remove',
  'fluxer_invite_create',
  'fluxer_access_set'
] as const

export function createAdminTools(context: AdminContext): McpTool[] {
  const tools: AdminTool[] = [
    {
      name: 'fluxer_admin_list',
      title: 'List a Fluxer server\'s channels, roles or members',
      description: 'Lists the channels, roles or members (up to 1000, page with `after`) of a server.',
      properties: {
        guild_id: SNOWFLAKE,
        what: { type: 'string', enum: ['channels', 'roles', 'members'] },
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
        after: { ...SNOWFLAKE, description: 'Members only: the last user id of the previous page' }
      },
      required: ['guild_id', 'what'],
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(args) {
        const guildId = id(args, 'guild_id', true)
        const what = args.what
        if (what === 'channels' || what === 'roles') {
          const list = await needs(null, () => context.rest().request<unknown[]>('GET', `/guilds/${guildId}/${what}`))
          return json(list)
        }
        if (what !== 'members') throw new Error('what is channels, roles or members')
        const limit = Math.min(1000, Math.max(1, Number(args.limit ?? 100) || 100))
        const members = await needs(null, () =>
          context.rest().request<unknown[]>('GET', `/guilds/${guildId}/members`, {
            query: { limit, after: id(args, 'after') }
          })
        )
        return json(members)
      }
    },
    {
      name: 'fluxer_channel_create',
      title: 'Create a Fluxer channel',
      description: 'Creates a text or voice channel, or a category, on a server.',
      properties: {
        guild_id: SNOWFLAKE,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        type: { type: 'string', enum: ['text', 'voice', 'category'], default: 'text' },
        topic: { type: 'string', maxLength: 1024 },
        parent_id: { ...SNOWFLAKE, description: 'The category to put it in' }
      },
      required: ['guild_id', 'name'],
      annotations: { openWorldHint: true },
      async run(args) {
        const guildId = id(args, 'guild_id', true)
        const name = text(args, 'name', 100)
        if (!name) throw new Error('name is required')
        const type = CHANNEL_TYPES[String(args.type ?? 'text')]
        if (type === undefined) throw new Error('type is text, voice or category')
        const body: Record<string, unknown> = { type, name }
        const topic = text(args, 'topic', 1024)
        if (topic !== undefined && type === 0) body.topic = topic
        const parentId = id(args, 'parent_id')
        if (parentId && type !== 4) body.parent_id = parentId
        const channel = await needs('MANAGE_CHANNELS', () =>
          context.rest().request('POST', `/guilds/${guildId}/channels`, { body })
        )
        return json(channel)
      }
    },
    {
      name: 'fluxer_channel_edit',
      title: 'Edit a Fluxer channel',
      description: 'Renames a channel, changes its topic, or moves it to another category.',
      properties: {
        channel_id: SNOWFLAKE,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        topic: { type: 'string', maxLength: 1024 },
        parent_id: { ...SNOWFLAKE, description: 'The category to move it to' }
      },
      required: ['channel_id'],
      annotations: { idempotentHint: true, openWorldHint: true },
      async run(args) {
        const channelId = id(args, 'channel_id', true)
        const changes: Record<string, unknown> = {}
        const name = text(args, 'name', 100)
        if (name) changes.name = name
        const topic = text(args, 'topic', 1024)
        if (topic !== undefined) changes.topic = topic
        const parentId = id(args, 'parent_id')
        if (parentId) changes.parent_id = parentId
        if (Object.keys(changes).length === 0) throw new Error('Give a name, topic or parent_id to change')
        // Fluxer's channel update body is keyed by the channel type, so read it first.
        const rest = context.rest()
        const channel = await needs(null, () => rest.getChannel(channelId))
        const updated = await needs('MANAGE_CHANNELS', () =>
          rest.request('PATCH', `/channels/${channelId}`, { body: { type: channel.type, ...changes } })
        )
        return json(updated)
      }
    },
    {
      name: 'fluxer_role_set',
      title: 'Give or take a Fluxer role',
      description: 'Gives a member a role, or takes it away with remove: true. The bot\'s own role must be above it.',
      properties: {
        guild_id: SNOWFLAKE,
        user_id: SNOWFLAKE,
        role_id: SNOWFLAKE,
        remove: { type: 'boolean', default: false }
      },
      required: ['guild_id', 'user_id', 'role_id'],
      annotations: { idempotentHint: true, openWorldHint: true },
      async run(args) {
        const guildId = id(args, 'guild_id', true)
        const userId = id(args, 'user_id', true)
        const roleId = id(args, 'role_id', true)
        const remove = args.remove === true
        await needs('MANAGE_ROLES', () =>
          context.rest().request(remove ? 'DELETE' : 'PUT', `/guilds/${guildId}/members/${userId}/roles/${roleId}`)
        )
        return json({ ok: true, user_id: userId, role_id: roleId, removed: remove })
      }
    },
    {
      name: 'fluxer_pin',
      title: 'Pin or unpin a Fluxer message',
      description: 'Pins a message in its channel, or unpins it with unpin: true.',
      properties: { channel_id: SNOWFLAKE, message_id: SNOWFLAKE, unpin: { type: 'boolean', default: false } },
      required: ['channel_id', 'message_id'],
      annotations: { idempotentHint: true, openWorldHint: true },
      async run(args) {
        const channelId = id(args, 'channel_id', true)
        const messageId = id(args, 'message_id', true)
        const unpin = args.unpin === true
        await needs('PIN_MESSAGES', () =>
          context.rest().request(unpin ? 'DELETE' : 'PUT', `/channels/${channelId}/pins/${messageId}`)
        )
        return json({ ok: true, message_id: messageId, pinned: !unpin })
      }
    },
    {
      name: 'fluxer_message_remove',
      title: 'Delete anyone\'s Fluxer message',
      description: 'Deletes any message in a channel, including other people\'s.',
      properties: { channel_id: SNOWFLAKE, message_id: SNOWFLAKE },
      required: ['channel_id', 'message_id'],
      annotations: { destructiveHint: true, openWorldHint: true },
      async run(args) {
        const channelId = id(args, 'channel_id', true)
        const messageId = id(args, 'message_id', true)
        await needs('MANAGE_MESSAGES', () => context.rest().deleteMessage(channelId, messageId))
        return json({ ok: true, message_id: messageId })
      }
    },
    {
      name: 'fluxer_invite_create',
      title: 'Create a Fluxer invite',
      description: 'Creates an invite to a channel. max_age in seconds (0: never expires), max_uses (0: unlimited).',
      properties: {
        channel_id: SNOWFLAKE,
        max_age: { type: 'integer', minimum: 0, maximum: 604800, default: 86400 },
        max_uses: { type: 'integer', minimum: 0, maximum: 100, default: 0 }
      },
      required: ['channel_id'],
      annotations: { openWorldHint: true },
      async run(args) {
        const channelId = id(args, 'channel_id', true)
        const maxAge = Math.min(604800, Math.max(0, Number(args.max_age ?? 86400) || 0))
        const maxUses = Math.min(100, Math.max(0, Number(args.max_uses ?? 0) || 0))
        const invite = await needs('CREATE_INSTANT_INVITE', () =>
          context.rest().request<{ code?: string }>('POST', `/channels/${channelId}/invites`, {
            body: { max_age: maxAge, max_uses: maxUses, unique: true }
          })
        )
        const code = typeof invite?.code === 'string' ? invite.code : null
        return json({ code, url: code ? `${context.inviteBase().replace(/\/+$/, '')}/${code}` : null })
      }
    },
    {
      name: 'fluxer_access_set',
      title: 'Change who can wake the Fluxer bot',
      description:
        'Changes the access settings (read them with fluxer_access_get). add / remove are id lists per setting: allowedUsers, allowedRoles, allowedChannels, blockedUsers, dmAllowedUsers. Narrowing applies at once. Anything that lets more people in (removing the last id of allowedUsers, allowedRoles or allowedChannels included) is only applied after the owner reacts ✅ to a DM the bot sends them; so is a change that would leave the owner no way to wake the bot. Owners cannot be changed.',
      properties: {
        add: { type: 'object', description: 'Ids to add, per list' },
        remove: { type: 'object', description: 'Ids to remove, per list' },
        onlyInThreads: { type: 'boolean' },
        respondToDMs: { type: 'boolean' }
      },
      required: [],
      annotations: { idempotentHint: true, openWorldHint: true },
      async run(args, ownerId) {
        const { grant: _grant, event_message_id: _event, ...change } = args
        const unknown = Object.keys(change).filter((key) => !['add', 'remove', 'onlyInThreads', 'respondToDMs'].includes(key))
        if (unknown.length > 0) throw new Error(`Cannot change ${unknown.join(', ')} with this tool`)
        return json(await context.changeAccess(ownerId, change))
      }
    }
  ]
  return tools.map((tool) => guarded(context, tool))
}
