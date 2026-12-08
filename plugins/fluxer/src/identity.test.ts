import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import type { FetchLike } from './fluxer/instance'
import { FluxerRest } from './fluxer/rest'
import { AVATAR_UNVERIFIED_TRIES, AVATAR_WINDOW_MS, readOrcaBot, syncGuilds, type AppliedMap } from './identity'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9])
const API = 'https://chat.example.test/api'

let dirs: string[] = []

async function botsDir(bots: Record<string, { json: Record<string, unknown>; avatar?: Buffer }>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fluxer-identity-'))
  dirs.push(dir)
  for (const [folder, bot] of Object.entries(bots)) {
    await mkdir(join(dir, folder))
    await writeFile(join(dir, folder, 'bot.json'), JSON.stringify(bot.json))
    if (bot.avatar) {
      await writeFile(join(dir, folder, 'avatar.png'), bot.avatar)
    }
  }
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  dirs = []
})

type Member = { nick: string | null; avatar: string | null }

/**
 * A Fluxer with servers that behave like the real one: a server without CHANGE_NICKNAME or
 * without per-server profiles answers 200 and drops the field.
 */
function fakeFluxer(guilds: { id: string; name: string; nickAllowed: boolean; avatarAllowed: boolean; avatar?: string }[]) {
  const members = new Map<string, Member>(guilds.map((guild) => [guild.id, { nick: null, avatar: guild.avatar ?? null }]))
  const patches: { guild: string; body: Record<string, unknown> }[] = []
  let failNextGet: string | null = null
  let rateLimited = false
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    if (!url.hostname.endsWith('.example.test')) {
      throw new Error(`blocked request to ${url.hostname}`)
    }
    const method = init?.method ?? 'GET'
    if (url.pathname === '/api/v1/users/@me/guilds') {
      return Response.json(guilds.map(({ id, name }) => ({ id, name })))
    }
    const match = /^\/api\/v1\/guilds\/(\d+)\/members\/@me$/.exec(url.pathname)
    const guild = match ? guilds.find((entry) => entry.id === match[1]) : undefined
    if (!guild) {
      return Response.json({ message: 'not found' }, { status: 404 })
    }
    const member = members.get(guild.id)!
    if (method === 'GET') {
      if (failNextGet === guild.id && patches.length > 0) {
        failNextGet = null
        return Response.json({ message: 'boom' }, { status: 400 })
      }
      return Response.json(member)
    }
    if (rateLimited) {
      return Response.json({ retry_after: 7, global: false }, { status: 429 })
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    patches.push({ guild: guild.id, body })
    if (typeof body.nick === 'string' && guild.nickAllowed) {
      member.nick = body.nick
    }
    if (typeof body.avatar === 'string' && guild.avatarAllowed) {
      member.avatar = `hash-${patches.length}`
    }
    return Response.json(member)
  }
  let now = 0
  const clock = { now: () => now, sleep: async (ms: number) => void (now += Math.max(1, ms)) }
  const rest = new FluxerRest({ api: API, token: 'test-token', fetch, clock })
  return {
    rest,
    patches,
    failGetAfterPatch: (guild: string) => (failNextGet = guild),
    rateLimit: () => (rateLimited = true)
  }
}

describe('readOrcaBot', () => {
  test('finds a bot by name, folder or id, ignoring case, with its uploaded avatar', async () => {
    const dir = await botsDir({
      hoshi: { json: { id: 'id-h', name: 'Hoshi', avatar: 'upload:abc' }, avatar: PNG },
      orb: { json: { id: 'id-o', name: 'Orb', avatar: 'upload:def' }, avatar: PNG2 }
    })
    const byName = await readOrcaBot(dir, 'hoshi', '')
    assert.equal(byName.name, 'Hoshi')
    assert.equal(byName.avatarSource, 'upload')
    assert.match(byName.avatar!.dataUri, /^data:image\/png;base64,/)
    assert.equal((await readOrcaBot(dir, 'ID-O', '')).name, 'Orb')
    await assert.rejects(readOrcaBot(dir, 'nobody', ''), /No Orca bot named "nobody"/)
    await assert.rejects(readOrcaBot(join(dir, 'missing'), 'hoshi', ''), /missing/)
  })

  test('a mascot avatar syncs the name only and says why; an avatar path replaces it', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi', avatar: 'mascot:A1' } } })
    const mascot = await readOrcaBot(dir, 'Hoshi', '')
    assert.equal(mascot.avatar, null)
    assert.equal(mascot.avatarSource, 'mascot')
    assert.match(mascot.avatarNote!, /mascot/)

    const file = join(dir, 'picked.png')
    await writeFile(file, PNG)
    const picked = await readOrcaBot(dir, 'Hoshi', file)
    assert.equal(picked.avatarSource, 'path')
    assert.notEqual(picked.fingerprint, mascot.fingerprint, 'a new avatar changes the fingerprint')

    const text = join(dir, 'notes.txt')
    await writeFile(text, 'hello')
    await assert.rejects(readOrcaBot(dir, 'Hoshi', text), /not a PNG or JPEG/)
  })

  test('the name comes from bot.json name, and it is part of the fingerprint', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi', displayName: 'Hoshi Bot' } } })
    const bot = await readOrcaBot(dir, 'hoshi', '')
    assert.equal(bot.name, 'Hoshi')
    await writeFile(join(dir, 'hoshi', 'bot.json'), JSON.stringify({ name: 'Hoshi 2', displayName: 'Hoshi Bot' }))
    assert.notEqual((await readOrcaBot(dir, 'hoshi', '')).fingerprint, bot.fingerprint)
  })
})

describe('syncGuilds', () => {
  test('reads every server back: what Fluxer dropped is reported per server, not counted as done', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi', avatar: 'upload:a' }, avatar: PNG } })
    const bot = await readOrcaBot(dir, 'hoshi', '')
    const fluxer = fakeFluxer([
      { id: '1', name: 'Open', nickAllowed: true, avatarAllowed: true },
      { id: '2', name: 'Strict', nickAllowed: false, avatarAllowed: false }
    ])
    const first = await syncGuilds(fluxer.rest, bot, {}, [])
    assert.deepEqual(
      first.guilds.map((guild) => [guild.guildName, guild.nick, guild.avatar]),
      [
        ['Open', 'applied', 'applied'],
        ['Strict', 'no-permission', 'feature-off']
      ]
    )
    assert.equal(first.applied['1']!.nick, 'Hoshi')
    assert.equal(first.applied['2']!.nick, null, 'a dropped nickname is not recorded as applied')
    assert.equal(first.retryAfterMs, null)
    assert.equal(fluxer.patches.length, 2)

    // Nothing changed: the open server gets no write at all; the strict one is tried again.
    const second = await syncGuilds(fluxer.rest, bot, first.applied, first.guilds)
    assert.deepEqual(fluxer.patches.slice(2).map((patch) => patch.guild), ['2'])
    assert.equal(second.guilds[0]!.nick, 'applied', 'an untouched server keeps its last state')
  })

  test('only a changed avatar is sent again (Fluxer allows 25 avatar changes per 30 minutes)', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi', avatar: 'upload:a' }, avatar: PNG } })
    const fluxer = fakeFluxer([{ id: '1', name: 'Open', nickAllowed: true, avatarAllowed: true }])
    const first = await syncGuilds(fluxer.rest, await readOrcaBot(dir, 'hoshi', ''), {}, [])
    await writeFile(join(dir, 'hoshi', 'avatar.png'), PNG2)
    const changed = await syncGuilds(fluxer.rest, await readOrcaBot(dir, 'hoshi', ''), first.applied, first.guilds)
    assert.deepEqual(Object.keys(fluxer.patches[1]!.body), ['avatar'])
    assert.equal(changed.guilds[0]!.avatar, 'applied')
  })

  test('an unverified avatar is resent at most 3 times per 30 minutes by automatic syncs; the manual sync still tries', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi', avatar: 'upload:a' }, avatar: PNG } })
    const bot = await readOrcaBot(dir, 'hoshi', '')
    // Fluxer keeps the old server avatar whatever is sent: every write reads back as unverified.
    const fluxer = fakeFluxer([{ id: '1', name: 'Sticky', nickAllowed: true, avatarAllowed: false, avatar: 'old-hash' }])
    const avatarWrites = () => fluxer.patches.filter((patch) => 'avatar' in patch.body).length
    let outcome = await syncGuilds(fluxer.rest, bot, {}, [], false, 0)
    assert.equal(outcome.guilds[0]!.avatar, 'unverified')
    for (let minute = 1; minute <= 10; minute += 1) {
      // Reconnects: each one runs an automatic sync.
      outcome = await syncGuilds(fluxer.rest, bot, outcome.applied, outcome.guilds, false, minute * 60_000)
    }
    assert.equal(avatarWrites(), AVATAR_UNVERIFIED_TRIES)
    assert.equal(outcome.guilds[0]!.avatar, 'unverified')

    // The manual sync is the owner asking; it is not held back.
    outcome = await syncGuilds(fluxer.rest, bot, outcome.applied, outcome.guilds, true, 11 * 60_000)
    assert.equal(avatarWrites(), AVATAR_UNVERIFIED_TRIES + 1)

    // Once the first tries are older than 30 minutes, automatic syncs may try again.
    outcome = await syncGuilds(fluxer.rest, bot, outcome.applied, outcome.guilds, false, AVATAR_WINDOW_MS + 2 * 60_000)
    assert.equal(avatarWrites(), AVATAR_UNVERIFIED_TRIES + 2)
  })

  test('a failed read-back is "unverified", and 429 hands back the wait instead of looping', async () => {
    const dir = await botsDir({ hoshi: { json: { name: 'Hoshi' } } })
    const bot = await readOrcaBot(dir, 'hoshi', '')
    const fluxer = fakeFluxer([{ id: '1', name: 'Open', nickAllowed: true, avatarAllowed: true }])
    fluxer.failGetAfterPatch('1')
    const unverified = await syncGuilds(fluxer.rest, bot, {}, [])
    assert.equal(unverified.guilds[0]!.nick, 'unverified')
    assert.equal(unverified.guilds[0]!.avatar, 'none')
    assert.equal(unverified.applied['1']!.nick, null)

    fluxer.rateLimit()
    const limited = await syncGuilds(fluxer.rest, bot, {} as AppliedMap, [])
    assert.equal(limited.retryAfterMs, 7000)
    assert.equal(limited.guilds[0]!.detail, 'Rate limited by Fluxer')
  })
})
