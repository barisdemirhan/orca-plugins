// Who may wake the bot: the settings, what counts as widening them, and who the bot may DM.
import type { FluxerConfig } from './protocol'

export const ACCESS_LISTS = ['allowedUsers', 'allowedRoles', 'allowedChannels', 'blockedUsers', 'dmAllowedUsers'] as const
export const ACCESS_FLAGS = ['onlyInThreads', 'respondToDMs'] as const

export type AccessList = (typeof ACCESS_LISTS)[number]
export type AccessSettings = Pick<FluxerConfig, AccessList | (typeof ACCESS_FLAGS)[number]>

export function accessOf(config: FluxerConfig): AccessSettings {
  return {
    allowedUsers: config.allowedUsers,
    allowedRoles: config.allowedRoles,
    allowedChannels: config.allowedChannels,
    blockedUsers: config.blockedUsers,
    dmAllowedUsers: config.dmAllowedUsers,
    onlyInThreads: config.onlyInThreads,
    respondToDMs: config.respondToDMs
  }
}

/**
 * The settings of `next` that let more people wake the bot than `current` did. This is the one
 * definition of "widening": /setup refuses some of these, and the access tool holds them all for
 * the owner's ✅.
 *
 * Removing the last id of allowedUsers, allowedRoles or allowedChannels widens, because an empty
 * list is open to everyone. An emptied dmAllowedUsers leaves only the owners, so it narrows.
 */
export function widenedSettings(current: AccessSettings, next: AccessSettings): (keyof AccessSettings)[] {
  const widened: (keyof AccessSettings)[] = []
  const adds = (key: AccessList): boolean => next[key].some((id) => !current[key].includes(id))
  const emptied = (key: AccessList): boolean => current[key].length > 0 && next[key].length === 0
  if (current.onlyInThreads && !next.onlyInThreads) widened.push('onlyInThreads')
  if (!current.respondToDMs && next.respondToDMs) widened.push('respondToDMs')
  if (current.blockedUsers.some((id) => !next.blockedUsers.includes(id))) widened.push('blockedUsers')
  // The two lists add up (a listed user OR a listed role), so once either is set, an id added to
  // either one lets more people in.
  const restricted = current.allowedUsers.length > 0 || current.allowedRoles.length > 0
  for (const key of ['allowedUsers', 'allowedRoles'] as const) {
    if (emptied(key) || (restricted && adds(key))) widened.push(key)
  }
  if (emptied('allowedChannels') || (current.allowedChannels.length > 0 && adds('allowedChannels'))) {
    widened.push('allowedChannels')
  }
  if (adds('dmAllowedUsers')) widened.push('dmAllowedUsers')
  return widened
}

/** Whether the bot may start or continue a DM with `userId`: listed or an owner, and not blocked. */
export function dmRefusal(config: FluxerConfig, userId: string): string | null {
  if (config.blockedUsers.includes(userId)) {
    return `The bot does not DM user ${userId}: they are blocked (blockedUsers). Only an owner can unblock them, with fluxer_access_set or in the Fluxer panel.`
  }
  if (!config.ownerUsers.includes(userId) && !config.dmAllowedUsers.includes(userId)) {
    return `The bot does not DM user ${userId}: they are not an owner and not on the DM list (dmAllowedUsers). Ask an owner to add them, with fluxer_access_set or in the Fluxer panel.`
  }
  return null
}
