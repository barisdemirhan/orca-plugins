// Raw Fluxer payloads as the gateway and REST API send them (same shapes @fluxerjs/core wraps).

export type FluxerUser = {
  id: string
  username: string
  discriminator?: string
  global_name?: string | null
  bot?: boolean
}

export type FluxerAttachment = {
  id: string
  filename: string
  url?: string
  size?: number
  content_type?: string | null
}

export type FluxerMessageReference = {
  message_id?: string
  channel_id?: string
  guild_id?: string | null
}

export type FluxerMessage = {
  id: string
  channel_id: string
  guild_id?: string | null
  author: FluxerUser
  content: string
  timestamp?: string
  edited_timestamp?: string | null
  type?: number
  webhook_id?: string | null
  mentions?: FluxerUser[]
  mention_roles?: string[]
  mention_everyone?: boolean
  message_reference?: FluxerMessageReference | null
  referenced_message?: FluxerMessage | null
  attachments?: FluxerAttachment[]
}

/** `MESSAGE_CREATE` dispatch data: the message plus where it was sent. */
export type MessageCreateEvent = FluxerMessage & {
  channel_type?: number
  member?: { roles?: string[] } | null
  mention_here?: boolean
}

export type ReactionEvent = {
  user_id: string
  channel_id: string
  message_id: string
  guild_id?: string | null
  emoji: { id?: string | null; name: string }
  member?: { roles?: string[]; user?: { bot?: boolean } | null } | null
}

export type FluxerChannel = {
  id: string
  type: number
  name?: string | null
  guild_id?: string | null
  parent_id?: string | null
  /** DM channels: the people in it, the bot itself left out. */
  recipients?: FluxerUser[]
}

export const ChannelType = {
  GuildText: 0,
  DM: 1,
  GroupDM: 3,
  GuildAnnouncement: 5,
  AnnouncementThread: 10,
  PublicThread: 11,
  PrivateThread: 12,
  GuildForum: 15
} as const

export function isThreadChannel(type: number | undefined): boolean {
  return type === 10 || type === 11 || type === 12
}

export function isDirectChannel(type: number | undefined): boolean {
  return type === ChannelType.DM || type === ChannelType.GroupDM
}

export type ReadyEvent = {
  session_id: string
  user: FluxerUser
  resume_gateway_url?: string
}
