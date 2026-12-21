// Changes to the access settings asked for by an agent woken by an owner. Narrowing applies at
// once. Widening, or narrowing that would leave that owner no way to wake the bot, waits: the plugin itself DMs that owner what would change and applies it only on
// the owner's own ✅ on that message. Waiting requests live in memory, so a restart drops them.
import { ACCESS_FLAGS, ACCESS_LISTS, accessOf, widenedSettings, type AccessList, type AccessSettings } from './access'
import { RecentIds } from './filter'
import { FluxerHttpError, type FluxerRest } from './fluxer/rest'
import { isDirectChannel, isThreadChannel, type ReactionEvent } from './fluxer/types'
import type { FluxerConfig } from './protocol'

export const APPROVAL_TTL_MS = 10 * 60 * 1000
const MAX_IDS_PER_REQUEST = 30
const MAX_NOTICE_LENGTH = 4000
const APPROVE = '✅'
const REJECT = '❌'
/** Channel types nobody writes messages in: category, forum, link. */
const NO_MESSAGES = [4, 15, 998]

export class StaleAccess extends Error {
  constructor() {
    super('The access settings changed meanwhile; nothing was saved. Read them and ask again.')
  }
}

export type AccessRequestContext = {
  config(): FluxerConfig
  /** Throws for a patch that cannot be saved. */
  validate(patch: Partial<AccessSettings>): void
  /** Throws StaleAccess when the settings are no longer `expected`; on any error nothing changes. */
  save(patch: Partial<AccessSettings>, expected: string): Promise<unknown>
  rest(): FluxerRest
  botUserId(): string | null
  now(): number
  log(message: string): void
}

type Request = {
  ownerId: string
  channelId: string
  patch: Partial<AccessSettings>
  /** The settings the owner was shown the change against; any other state voids the request. */
  before: string
  expiresAt: number
}

type Change = { add: Partial<Record<AccessList, string[]>>; remove: Partial<Record<AccessList, string[]>> } & Partial<
  Pick<AccessSettings, (typeof ACCESS_FLAGS)[number]>
>

function idsByList(raw: unknown, label: string): Partial<Record<AccessList, string[]>> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} is an object of id lists`)
  const lists: Partial<Record<AccessList, string[]>> = {}
  for (const [key, ids] of Object.entries(raw)) {
    if (!(ACCESS_LISTS as readonly string[]).includes(key)) {
      throw new Error(`${label}.${key} cannot be changed here. Lists: ${ACCESS_LISTS.join(', ')}. Owners never change this way.`)
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !/^[0-9]{1,20}$/.test(id))) {
      throw new Error(`${label}.${key} is a list of Fluxer ids (digits, as text)`)
    }
    lists[key as AccessList] = [...new Set(ids as string[])]
  }
  return lists
}

export function parseChange(input: Record<string, unknown>): Change {
  const change: Change = { add: idsByList(input.add, 'add'), remove: idsByList(input.remove, 'remove') }
  for (const flag of ACCESS_FLAGS) {
    const value = input[flag]
    if (value === undefined || value === null) continue
    if (typeof value !== 'boolean') throw new Error(`${flag} is true or false`)
    change[flag] = value
  }
  return change
}

/** A name as it may stand in the confirmation: one line, no markdown, no invisible characters. */
function plain(name: unknown): string {
  const cleaned = typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, ' ').trim().slice(0, 60) : ''
  return `\`${cleaned || '?'}\``
}

export class AccessRequests {
  private readonly waiting = new Map<string, Request>()
  /** Every confirmation message of this run, waiting or not: agent tools may not touch them. */
  private readonly notices = new RecentIds()
  private sending: Promise<unknown> = Promise.resolve()

  constructor(private readonly context: AccessRequestContext) {}

  clear(): void {
    this.waiting.clear()
  }

  deleted(messageId: string): void {
    this.waiting.delete(messageId)
  }

  /** Waits for a confirmation being sent, so its id is known before a tool may touch it. */
  async isNotice(messageId: string): Promise<boolean> {
    await this.sending
    return this.notices.has(messageId)
  }

  /** `ownerId` is the author of the message whose admin grant the agent brought. */
  async change(ownerId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const change = parseChange(input)
    const current = accessOf(this.context.config())
    const next: AccessSettings = { ...current }
    const patch: Partial<AccessSettings> = {}
    for (const key of ACCESS_LISTS) {
      const removed = change.remove[key] ?? []
      const list = [...new Set([...current[key], ...(change.add[key] ?? [])])].filter((id) => !removed.includes(id))
      if (list.length !== current[key].length || list.some((id) => !current[key].includes(id))) {
        next[key] = list
        patch[key] = list
      }
    }
    for (const flag of ACCESS_FLAGS) {
      const value = change[flag]
      if (value !== undefined && value !== current[flag]) {
        next[flag] = value
        patch[flag] = value
      }
    }
    if (Object.keys(patch).length === 0) {
      return { changed: false, settings: current }
    }
    const owners = this.context.config().ownerUsers
    if (next.blockedUsers.some((id) => owners.includes(id) && !current.blockedUsers.includes(id))) {
      throw new Error('An owner cannot be blocked this way: it would lock them out of the bot. Use the Fluxer panel.')
    }
    this.context.validate(patch)
    const widened = widenedSettings(current, next)
    const lockedOut = !(await this.ownerCanWake(ownerId, next))
    if (widened.length === 0 && !lockedOut) {
      await this.context.save(patch, JSON.stringify(current))
      return { changed: true, settings: accessOf(this.context.config()) }
    }
    const sent = this.sending.then(() => this.ask(ownerId, current, next, patch, lockedOut))
    this.sending = sent.catch(() => undefined)
    await sent
    return {
      changed: false,
      waiting_for_owner: true,
      widens: widened,
      ...(lockedOut ? { locks_owner_out: true } : {}),
      note: 'Nothing has changed yet, narrowing parts of this request included. The owner was sent a DM and has 10 minutes to react ✅. You cannot approve it; do not ask again unless the owner wants it.'
    }
  }

  /** Whether `ownerId` could still wake the bot: by DM, or in a channel it would listen to. */
  private async ownerCanWake(ownerId: string, settings: AccessSettings): Promise<boolean> {
    if (settings.blockedUsers.includes(ownerId)) return false
    // Owners may always DM and always pass the "who can ask" lists.
    if (settings.respondToDMs || settings.allowedChannels.length === 0) return true
    for (const id of settings.allowedChannels) {
      const channel = await this.find(() => this.context.rest().getChannel(id))
      if (!channel || isDirectChannel(channel.type) || NO_MESSAGES.includes(channel.type)) continue
      if (!settings.onlyInThreads || isThreadChannel(channel.type)) return true
    }
    return false
  }

  /** Null for what Fluxer does not have or does not let the bot see. */
  private async find<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof FluxerHttpError && (error.status === 403 || error.status === 404)) return null
      throw error
    }
  }

  private async ask(
    ownerId: string,
    current: AccessSettings,
    next: AccessSettings,
    patch: Partial<AccessSettings>,
    lockedOut: boolean
  ): Promise<void> {
    const rest = this.context.rest()
    const content = await this.describe(current, next, lockedOut)
    if (content.length > MAX_NOTICE_LENGTH) {
      throw new Error('Too many changes to show in one confirmation; ask for fewer ids at a time')
    }
    const dm = await rest.openDm(ownerId)
    // One request per owner: an older one is dropped, so a late ✅ on it does nothing.
    for (const [id, request] of this.waiting) {
      if (request.ownerId === ownerId || request.expiresAt < this.context.now()) this.waiting.delete(id)
    }
    const message = await rest.createMessage(dm.id, { content })
    this.notices.add(message.id)
    this.waiting.set(message.id, {
      ownerId,
      channelId: dm.id,
      patch,
      before: JSON.stringify(current),
      expiresAt: this.context.now() + APPROVAL_TTL_MS
    })
    for (const emoji of [APPROVE, REJECT]) {
      await rest.addReaction(dm.id, message.id, emoji).catch((error: unknown) => {
        this.context.log(`access request: could not add ${emoji}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  private async describe(current: AccessSettings, next: AccessSettings, lockedOut: boolean): Promise<string> {
    const lines: string[] = []
    const changes = ACCESS_LISTS.flatMap((key) => [
      ...next[key].filter((id) => !current[key].includes(id)).map((id) => ({ key, id, verb: 'add' })),
      ...current[key].filter((id) => !next[key].includes(id)).map((id) => ({ key, id, verb: 'remove' }))
    ])
    if (changes.length > MAX_IDS_PER_REQUEST) {
      throw new Error(`Change at most ${MAX_IDS_PER_REQUEST} ids at a time`)
    }
    for (const { key, id, verb } of changes) {
      lines.push(`• ${key}: ${verb} ${await this.nameOf(key, id)}`)
    }
    for (const flag of ACCESS_FLAGS) {
      if (current[flag] !== next[flag]) lines.push(`• ${flag}: ${current[flag] ? 'on' : 'off'} → ${next[flag] ? 'on' : 'off'}`)
    }
    const open = (settings: AccessSettings): boolean => settings.allowedUsers.length === 0 && settings.allowedRoles.length === 0
    if (!open(current) && open(next)) {
      lines.push('Result: allowedUsers and allowedRoles become empty, so EVERYONE in the channels can wake me.')
    }
    if (current.allowedChannels.length > 0 && next.allowedChannels.length === 0) {
      lines.push('Result: allowedChannels becomes empty, so I listen in EVERY channel I can see.')
    }
    if (lockedOut) {
      lines.push('WARNING: after this change YOU COULD NOT WAKE ME AT ALL (no DM, no channel where I would hear you), and you could not undo it from Fluxer.')
    }
    const widens = widenedSettings(current, next).length > 0
    return [
      `Fluxer bot: an agent working from your message asks to ${widens ? 'WIDEN' : 'change'} who can wake me.`,
      ...lines,
      `React ${APPROVE} to apply or ${REJECT} to cancel. One use, valid 10 minutes. Nothing changes until you react.`
    ].join('\n')
  }

  private async nameOf(key: AccessList, id: string): Promise<string> {
    const rest = this.context.rest()
    const find = <T>(run: () => Promise<T>): Promise<T | null> => this.find(run)
    if (key === 'allowedChannels') {
      const channel = await find(() => rest.getChannel(id))
      return channel?.name ? `channel ${plain(channel.name)} (id ${id})` : `channel with unknown name (id ${id})`
    }
    if (key === 'allowedRoles') {
      const guilds = (await find(() => rest.request<{ id: string; name?: string }[]>('GET', '/users/@me/guilds'))) ?? []
      for (const guild of guilds) {
        const roles = await find(() => rest.request<{ id: string; name?: string }[]>('GET', `/guilds/${guild.id}/roles`))
        const role = roles?.find((entry) => entry.id === id)
        if (role) return `role ${plain(role.name)} on ${plain(guild.name)} (id ${id})`
      }
      return `role with unknown name (id ${id})`
    }
    const user = await find(() => rest.request<{ username?: string; global_name?: string | null }>('GET', `/users/${id}`))
    return user?.username
      ? `${plain(user.global_name || user.username)} (username ${plain(user.username)}, id ${id})`
      : `user with unknown name (id ${id})`
  }

  /** True when the reaction is on a confirmation message: it is handled here and wakes no agent. */
  async onReaction(reaction: ReactionEvent): Promise<boolean> {
    const request = this.waiting.get(reaction.message_id)
    if (!request) {
      return this.notices.has(reaction.message_id)
    }
    const emoji = reaction.emoji?.name?.replace(/\uFE0F/g, '')
    if (
      reaction.user_id !== request.ownerId ||
      reaction.user_id === this.context.botUserId() ||
      reaction.channel_id !== request.channelId ||
      (emoji !== APPROVE && emoji !== REJECT)
    ) {
      return true
    }
    // Single use: gone before anything is awaited.
    this.waiting.delete(reaction.message_id)
    await this.tell(request.channelId, await this.decide(request, emoji === APPROVE))
    return true
  }

  private async decide(request: Request, approved: boolean): Promise<string> {
    if (!approved) return 'Cancelled. Nothing changed.'
    if (this.context.now() > request.expiresAt) return 'That request has expired. Nothing changed; ask again.'
    if (!this.context.config().ownerUsers.includes(request.ownerId)) return 'You are no longer an owner. Nothing changed.'
    if (JSON.stringify(accessOf(this.context.config())) !== request.before) {
      return 'The access settings changed since I asked. Nothing changed; ask again.'
    }
    try {
      await this.context.save(request.patch, request.before)
    } catch (error) {
      if (error instanceof StaleAccess) return 'The access settings changed since I asked. Nothing changed; ask again.'
      this.context.log(`access request: saving failed: ${error instanceof Error ? error.message : String(error)}`)
      return 'Saving the change failed, so nothing changed. See the plugin log.'
    }
    this.context.log(`access changed with the approval of owner ${request.ownerId}`)
    return `Applied: ${Object.keys(request.patch).join(', ')}.`
  }

  private async tell(channelId: string, content: string): Promise<void> {
    try {
      await this.context.rest().createMessage(channelId, { content: `Fluxer bot: ${content}` })
    } catch (error) {
      this.context.log(`access request: could not tell the owner: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
