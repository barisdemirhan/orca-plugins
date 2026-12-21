// Decides which new messages wake an agent: a mention of the bot, a DM, a reply to the bot, or a
// message in a thread the bot follows. Everything else is ignored.
import { isDirectChannel, isThreadChannel, type MessageCreateEvent } from './fluxer/types'

export type WakeKind = 'mention' | 'dm' | 'reply' | 'thread' | 'choice'

export type FilterConfig = {
  botUserId: string
  respondToDMs: boolean
  ignoreBots: boolean
  /** Threads the bot answers in without a mention, until it leaves them. */
  followedThreads: ReadonlySet<string>
  /** When non-empty, only these channel or thread ids may wake the bot; DMs always may. */
  allowedChannels: ReadonlySet<string>
  /** Only DMs from these user ids wake the bot; an empty set means no DM does. */
  dmAllowedUsers: ReadonlySet<string>
  /** Channel messages only: when true, the bot wakes only inside threads (Discord automation `inThread`). */
  onlyInThreads?: boolean
  /** Channel messages only: when either set is non-empty, the author must be listed or hold a listed role. */
  allowedUsers?: ReadonlySet<string>
  allowedRoles?: ReadonlySet<string>
  /** Users who never wake the bot, in channels or DMs (Discord automation `exceptFrom`). Wins over every allow-list. */
  blockedUsers?: ReadonlySet<string>
}

/** Whether `userId`, holding `roles`, passes the "who can ask" lists; true when no list is set. */
export function mayAsk(config: FilterConfig, userId: string, roles: readonly string[] | undefined): boolean {
  const users = config.allowedUsers
  const allowed = config.allowedRoles
  if ((users?.size ?? 0) === 0 && (allowed?.size ?? 0) === 0) {
    return true
  }
  return Boolean(users?.has(userId)) || (roles ?? []).some((role) => allowed?.has(role))
}

export type Wake = { kind: WakeKind; message: MessageCreateEvent; text: string }

export function mentionsUser(message: MessageCreateEvent, userId: string): boolean {
  if (message.mentions?.some((user) => user.id === userId)) {
    return true
  }
  return new RegExp(`<@!?${userId}>`).test(message.content)
}

/** The message text with the bot's own mention removed. */
export function stripMention(content: string, userId: string): string {
  return content.replace(new RegExp(`<@!?${userId}>`, 'g'), '').replace(/\s+/g, ' ').trim()
}

export function classifyMessage(message: MessageCreateEvent, config: FilterConfig): Wake | null {
  const author = message.author
  if (!author || author.id === config.botUserId) {
    return null
  }
  if (config.ignoreBots && (author.bot || message.webhook_id)) {
    return null
  }
  if (config.blockedUsers?.has(author.id)) {
    return null
  }
  const text = stripMention(message.content ?? '', config.botUserId)
  // A message without a guild is a DM; the gateway may leave `channel_type` out.
  const isDm =
    !message.guild_id && (message.channel_type === undefined || isDirectChannel(message.channel_type))
  if (isDm) {
    if (!config.respondToDMs) {
      return null
    }
    if (!config.dmAllowedUsers.has(author.id)) {
      return null
    }
    return { kind: 'dm', message, text }
  }
  if (config.allowedChannels.size > 0 && !config.allowedChannels.has(message.channel_id)) {
    return null
  }
  if (config.onlyInThreads && !isThreadChannel(message.channel_type)) {
    return null
  }
  if (!mayAsk(config, author.id, message.member?.roles)) {
    return null
  }
  if (mentionsUser(message, config.botUserId)) {
    return { kind: 'mention', message, text }
  }
  if (message.referenced_message?.author?.id === config.botUserId) {
    return { kind: 'reply', message, text }
  }
  if (isThreadChannel(message.channel_type) && config.followedThreads.has(message.channel_id)) {
    return { kind: 'thread', message, text }
  }
  return null
}

/** Remembers recent ids so a resumed session's replayed events do not wake the bot twice. */
export class RecentIds {
  private readonly ids = new Set<string>()

  constructor(private readonly max = 1000) {}

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** True the first time `id` is seen. */
  add(id: string): boolean {
    if (this.ids.has(id)) {
      return false
    }
    this.ids.add(id)
    if (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value
      if (oldest !== undefined) {
        this.ids.delete(oldest)
      }
    }
    return true
  }
}
