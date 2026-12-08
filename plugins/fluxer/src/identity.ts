// Gives the Fluxer bot the linked Orca bot's name and avatar.
//
// A bot token cannot change its own account: Fluxer answers PATCH /users/@me and the
// application's bot route with 403 for bots. What a bot may change is its member profile on each
// server (PATCH /guilds/:id/members/@me): the nickname, and the avatar where the instance turned
// per-server profiles on. Fluxer drops either field silently when it is not allowed, so every
// write is read back with GET before it counts.
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { FluxerHttpError, type FluxerRest } from './fluxer/rest'
import type { IdentityGuild, IdentityState } from './protocol'

export const MAX_AVATAR_BYTES = 8 * 1024 * 1024
const MAX_GUILDS = 50
const NICK_MAX = 32

/**
 * The one manual step: a bot token cannot change the account name or avatar, so the person sets
 * them once in Fluxer. Menu path from fluxer_app: User Settings, "Developer" category
 * (SettingsConstants.tsx), "Applications" tab, the application, "Bot profile" section with
 * "Bot username" and "Bot avatar" (UserMessageDescriptors.ts).
 */
export function manualStep(name: string | null, avatarFile: string | null): string {
  const username = name ? name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 32) : '<name>'
  const avatar = avatarFile ? ` and avatar ${avatarFile}` : ''
  return `For the bot's global name and avatar: Fluxer → User Settings → Developer → Applications → your bot's application → Bot profile: username ${username}${avatar}.`
}

export const MANUAL_STEP = manualStep(null, null)

export type OrcaBotIdentity = {
  /** The folder name under the bots directory. */
  folder: string
  name: string
  avatar: { dataUri: string; sha: string } | null
  avatarSource: IdentityState['avatarSource']
  avatarNote: string | null
  /** Where the avatar file is on this host, for the manual account step. */
  avatarFile: string | null
  /** Changes whenever the name, avatarRevision or the avatar bytes change. */
  fingerprint: string
}

export function emptyIdentity(): IdentityState {
  return {
    status: 'off',
    orcaBot: null,
    targetName: null,
    avatarSource: 'none',
    avatarNote: null,
    avatarFile: null,
    accountNameMatches: null,
    manualStep: MANUAL_STEP,
    guilds: [],
    syncedAt: null,
    error: null,
    retryAt: null
  }
}

function imageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  return null
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function readImage(path: string): Promise<{ dataUri: string; sha: string }> {
  const real = await realpath(path)
  const info = await stat(real)
  if (!info.isFile() || info.size > MAX_AVATAR_BYTES) {
    throw new Error(`${path} is not an image file of at most 8 MB`)
  }
  const bytes = await readFile(real)
  const type = imageType(bytes)
  if (!type) {
    throw new Error(`${path} is not a PNG or JPEG image`)
  }
  return {
    dataUri: `data:${type};base64,${Buffer.from(bytes).toString('base64')}`,
    sha: createHash('sha256').update(bytes).digest('hex')
  }
}

type BotJson = { id?: unknown; name?: unknown; displayName?: unknown; avatar?: unknown; avatarRevision?: unknown }

/**
 * Finds the Orca bot by name, folder or id in `botsDir` (`~/.orca/bots` on the host that runs the
 * bot, which is also the host this worker runs on under `orca serve`).
 */
export async function readOrcaBot(botsDir: string, wanted: string, avatarPath: string): Promise<OrcaBotIdentity> {
  const key = wanted.trim().toLowerCase()
  let folders: string[]
  try {
    folders = await readdir(botsDir)
  } catch {
    throw new Error(`No Orca bots on this host (${botsDir} is missing)`)
  }
  for (const folder of folders.sort()) {
    let bot: BotJson
    try {
      bot = JSON.parse(await readFile(join(botsDir, folder, 'bot.json'), 'utf8')) as BotJson
    } catch {
      continue
    }
    const name = typeof bot.name === 'string' && bot.name.trim() !== ''
      ? bot.name.trim()
      : typeof bot.displayName === 'string' && bot.displayName.trim() !== '' ? bot.displayName.trim() : folder
    const matches = [folder, name, typeof bot.displayName === 'string' ? bot.displayName : '', typeof bot.id === 'string' ? bot.id : '']
      .some((candidate) => candidate.trim().toLowerCase() === key)
    if (!matches) {
      continue
    }
    const avatarField = typeof bot.avatar === 'string' ? bot.avatar : ''
    let avatar: OrcaBotIdentity['avatar'] = null
    let avatarSource: OrcaBotIdentity['avatarSource'] = 'none'
    let avatarNote: string | null = null
    let avatarFile: string | null = null
    const ownFile = join(botsDir, folder, 'avatar.png')
    if (avatarPath.trim() !== '') {
      avatar = await readImage(avatarPath.trim())
      avatarSource = 'path'
      avatarFile = avatarPath.trim()
    } else if (await isFile(ownFile)) {
      // Orca keeps the bot's avatar as avatar.png (512x512), whatever bot.json's avatar field says.
      try {
        avatar = await readImage(ownFile)
        avatarSource = 'upload'
        avatarFile = ownFile
      } catch (error) {
        avatarNote = `The Orca bot's avatar could not be read: ${error instanceof Error ? error.message : String(error)}`
      }
    } else if (avatarField.startsWith('mascot:')) {
      avatarSource = 'mascot'
      avatarNote =
        'This Orca bot uses a mascot and has no avatar.png on this host. Only the name is synced; set an avatar path (PNG or JPEG) to sync an avatar too.'
    }
    const revision = typeof bot.avatarRevision === 'number' ? bot.avatarRevision : 0
    const fingerprint = createHash('sha256').update(`${name}\n${revision}\n${avatar?.sha ?? ''}`).digest('hex')
    return { folder, name, avatar, avatarSource, avatarNote, avatarFile, fingerprint }
  }
  throw new Error(`No Orca bot named "${wanted}" on this host`)
}

type GuildSummary = { id: string; name?: string }
type MemberSummary = { nick?: string | null; avatar?: string | null }

/**
 * Fluxer allows 25 avatar changes per 30 minutes per server. An avatar whose write could not be
 * verified is sent again on later syncs, but at most this many times per window, so reconnects
 * never use up the server's avatar limit; the manual sync is not held back.
 */
export const AVATAR_WINDOW_MS = 30 * 60 * 1000
export const AVATAR_UNVERIFIED_TRIES = 3

/** What was last written and verified per server, so an avatar is only sent again when it changed. */
export type AppliedMap = Record<
  string,
  {
    nick: string | null
    avatarSha: string | null
    /** When an avatar with this sha was sent without Fluxer showing it (unverified). */
    avatarTries?: { sha: string; at: number[] }
  }
>

export type SyncOutcome = {
  guilds: IdentityGuild[]
  applied: AppliedMap
  /** Set when Fluxer kept answering 429: try again after this many ms. */
  retryAfterMs: number | null
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Applies the nickname and avatar on every server the bot is in, writing only what changed since
 * the last verified write, then reads each member back to tell what Fluxer kept.
 */
export async function syncGuilds(
  rest: FluxerRest,
  identity: OrcaBotIdentity,
  previous: AppliedMap,
  previousGuilds: IdentityGuild[],
  /** Read each member first and resend the nickname when Fluxer's differs (the manual command). */
  verify = false,
  now = Date.now()
): Promise<SyncOutcome> {
  const guilds = (await rest.request<GuildSummary[]>('GET', '/users/@me/guilds')).slice(0, MAX_GUILDS)
  const nick = identity.name.slice(0, NICK_MAX)
  const applied: AppliedMap = {}
  const results: IdentityGuild[] = []
  for (const guild of guilds) {
    const before = previous[guild.id]
    const earlier = previousGuilds.find((entry) => entry.guildId === guild.id)
    const path = `/guilds/${guild.id}/members/@me`
    const body: Record<string, unknown> = {}
    let current: MemberSummary | null = null
    if (verify) {
      try {
        current = await rest.request<MemberSummary>('GET', path)
      } catch (error) {
        if (error instanceof FluxerHttpError && error.status === 429) {
          return { guilds: results, applied: { ...previous, ...applied }, retryAfterMs: error.retryAfterMs ?? 60_000 }
        }
        current = null
      }
    }
    if (current ? current.nick !== nick : before?.nick !== nick) {
      body.nick = nick
    }
    // A dropped avatar (per-server profiles off) is recorded too, so it is not resent on every
    // reconnect; the manual command tries it again.
    const retryDropped = verify && earlier !== undefined && earlier.avatar !== 'applied' && earlier.avatar !== 'none'
    const tries = identity.avatar && before?.avatarTries?.sha === identity.avatar.sha
      ? before.avatarTries.at.filter((at) => now - at < AVATAR_WINDOW_MS)
      : []
    const held = !verify && tries.length >= AVATAR_UNVERIFIED_TRIES
    if (identity.avatar && !held && (before?.avatarSha !== identity.avatar.sha || retryDropped)) {
      body.avatar = identity.avatar.dataUri
    }
    const unverifiedTry = () => ({ sha: identity.avatar!.sha, at: [...tries, now] })
    const result: IdentityGuild = {
      guildId: guild.id,
      guildName: typeof guild.name === 'string' ? guild.name : guild.id,
      nick: current?.nick === nick ? 'applied' : 'unchanged',
      // An avatar that is not sent again keeps what the last sync found out about it.
      avatar: identity.avatar ? (earlier && before?.avatarSha === identity.avatar.sha ? earlier.avatar : 'unchanged') : 'none',
      detail: null
    }
    applied[guild.id] = before ?? { nick: null, avatarSha: null }
    if (current?.nick === nick) {
      applied[guild.id] = { ...applied[guild.id]!, nick }
    }
    if (Object.keys(body).length === 0) {
      if (current) {
        results.push({ ...(earlier ?? result), guildName: result.guildName, nick: 'applied' })
      } else {
        results.push(earlier ? { ...earlier, guildName: result.guildName } : result)
      }
      continue
    }
    try {
      const old = current ?? await rest.request<MemberSummary>('GET', path)
      await rest.request('PATCH', path, { body })
      let after: MemberSummary
      try {
        after = await rest.request<MemberSummary>('GET', path)
      } catch (error) {
        result.nick = 'nick' in body ? 'unverified' : result.nick
        result.avatar = 'avatar' in body ? 'unverified' : result.avatar
        result.detail = `Written, but reading it back failed: ${errorText(error)}`
        if ('avatar' in body) {
          applied[guild.id] = { ...applied[guild.id]!, avatarTries: unverifiedTry() }
        }
        results.push(result)
        continue
      }
      const record = { ...applied[guild.id]! }
      if ('nick' in body) {
        if (after.nick === nick) {
          result.nick = 'applied'
          record.nick = nick
        } else {
          result.nick = 'no-permission'
        }
      }
      if ('avatar' in body) {
        delete record.avatarTries
        if (after.avatar && after.avatar !== old.avatar) {
          result.avatar = 'applied'
          record.avatarSha = identity.avatar!.sha
        } else if (!after.avatar) {
          result.avatar = 'feature-off'
          record.avatarSha = identity.avatar!.sha
        } else {
          result.avatar = 'unverified'
          result.detail = 'The server avatar did not change; Fluxer may have kept the old one'
          record.avatarTries = unverifiedTry()
        }
      }
      applied[guild.id] = record
    } catch (error) {
      if (error instanceof FluxerHttpError && error.status === 429) {
        results.push({ ...result, nick: 'error', avatar: identity.avatar ? 'error' : 'none', detail: 'Rate limited by Fluxer' })
        return { guilds: results, applied: { ...previous, ...applied }, retryAfterMs: error.retryAfterMs ?? 60_000 }
      }
      result.nick = 'nick' in body ? 'error' : result.nick
      result.avatar = 'avatar' in body ? 'error' : result.avatar
      result.detail = errorText(error)
    }
    results.push(result)
  }
  return { guilds: results, applied, retryAfterMs: null }
}
