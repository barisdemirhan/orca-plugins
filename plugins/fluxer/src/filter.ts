// Decides which new messages wake an agent: a mention of the bot, a DM, a reply to the bot, or a
// message in a thread the bot follows. Everything else is ignored.
import { isDirectChannel, isThreadChannel, type MessageCreateEvent } from './fluxer/types'

export type WakeKind = 'mention' | 'dm' | 'reply' | 'thread'

export type FilterConfig = {
  botUserId: string
  respondToDMs: boolean
  ignoreBots: boolean
  /** Threads the bot answers in without a mention, until it leaves them. */
  followedThreads: ReadonlySet<string>
  /** When non-empty, only these channel or thread ids may wake the bot; DMs always may. */
  allowedChannels: ReadonlySet<string>
  /** When non-empty, only DMs from these user ids wake the bot. */
  dmAllowedUsers: ReadonlySet<string>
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
  const text = stripMention(message.content ?? '', config.botUserId)
  // A message without a guild is a DM; the gateway may leave `channel_type` out.
  const isDm =
    !message.guild_id && (message.channel_type === undefined || isDirectChannel(message.channel_type))
  if (isDm) {
    if (!config.respondToDMs) {
      return null
    }
    if (config.dmAllowedUsers.size > 0 && !config.dmAllowedUsers.has(author.id)) {
      return null
    }
    return { kind: 'dm', message, text }
  }
  if (config.allowedChannels.size > 0 && !config.allowedChannels.has(message.channel_id)) {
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
