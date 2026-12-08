// The server permissions the bot needs, in one place: the invite link, the README and the
// admin tools' error messages all read them from here.
//
// Bit values from fluxer: packages/constants/src/ChannelConstants.ts, `Permissions`.

export type PermissionName =
  | 'CREATE_INSTANT_INVITE'
  | 'MANAGE_CHANNELS'
  | 'ADD_REACTIONS'
  | 'VIEW_CHANNEL'
  | 'SEND_MESSAGES'
  | 'MANAGE_MESSAGES'
  | 'EMBED_LINKS'
  | 'ATTACH_FILES'
  | 'READ_MESSAGE_HISTORY'
  | 'CHANGE_NICKNAME'
  | 'MANAGE_ROLES'
  | 'PIN_MESSAGES'

export const PERMISSION_BITS: Record<PermissionName, number> = {
  CREATE_INSTANT_INVITE: 0,
  MANAGE_CHANNELS: 4,
  ADD_REACTIONS: 6,
  VIEW_CHANNEL: 10,
  SEND_MESSAGES: 11,
  MANAGE_MESSAGES: 13,
  EMBED_LINKS: 14,
  ATTACH_FILES: 15,
  READ_MESSAGE_HISTORY: 16,
  CHANGE_NICKNAME: 26,
  MANAGE_ROLES: 28,
  PIN_MESSAGES: 51
}

/** Why the plugin needs each permission, as the README lists them. */
export const REQUIRED_PERMISSIONS: { name: PermissionName; why: string }[] = [
  { name: 'VIEW_CHANNEL', why: 'see the channels it is woken in' },
  { name: 'SEND_MESSAGES', why: 'answer' },
  { name: 'READ_MESSAGE_HISTORY', why: 'read context and replies (fluxer_read, fluxer_find)' },
  { name: 'ADD_REACTIONS', why: 'the 👀 and ✅ reactions' },
  { name: 'ATTACH_FILES', why: 'send files with fluxer_post' },
  { name: 'EMBED_LINKS', why: 'link previews in its answers' },
  { name: 'CHANGE_NICKNAME', why: 'take the Orca bot name on each server' },
  { name: 'MANAGE_CHANNELS', why: 'admin tools: create and edit channels' },
  { name: 'MANAGE_ROLES', why: 'admin tools: give and take roles' },
  { name: 'MANAGE_MESSAGES', why: "admin tools: delete other people's messages" },
  { name: 'PIN_MESSAGES', why: 'admin tools: pin and unpin messages' },
  { name: 'CREATE_INSTANT_INVITE', why: 'admin tools: create invites' }
]

export function permissionValue(names: readonly PermissionName[]): bigint {
  return names.reduce((value, name) => value | (1n << BigInt(PERMISSION_BITS[name])), 0n)
}

/** The `permissions` value of the invite link. */
export const BOT_PERMISSIONS = permissionValue(REQUIRED_PERMISSIONS.map((entry) => entry.name)).toString()

/**
 * The link that adds the bot to a server (fluxer_api OAuth2Controller.ts `GET /oauth2/authorize`,
 * which hands bot invites to the web app's consent page with `permissions`).
 */
export function inviteUrl(webApp: string, applicationId: string): string {
  const url = new URL('/oauth2/authorize', webApp.replace(/\/+$/, '') + '/')
  url.searchParams.set('client_id', applicationId)
  url.searchParams.set('scope', 'bot')
  url.searchParams.set('permissions', BOT_PERMISSIONS)
  return url.toString()
}
