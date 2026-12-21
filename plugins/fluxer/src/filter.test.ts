import { assert, describe, test } from 'orca/testing'
import { classifyMessage, RecentIds, type FilterConfig } from './filter'
import type { MessageCreateEvent } from './fluxer/types'

const BOT = '100'

function config(overrides: Partial<FilterConfig> = {}): FilterConfig {
  return {
    botUserId: BOT,
    respondToDMs: true,
    ignoreBots: true,
    followedThreads: new Set(['300']),
    allowedChannels: new Set(),
    dmAllowedUsers: new Set(['1']),
    ...overrides
  }
}

function message(overrides: Partial<MessageCreateEvent> = {}): MessageCreateEvent {
  return {
    id: '400',
    channel_id: '200',
    guild_id: '900',
    channel_type: 0,
    author: { id: '1', username: 'ayse' },
    content: 'hello there',
    ...overrides
  }
}

const kind = (msg: MessageCreateEvent, cfg = config()): string | null => classifyMessage(msg, cfg)?.kind ?? null

describe('who can ask, threads only and blocked users', () => {
  const mention = { content: '<@100> hi', mentions: [{ id: BOT, username: 'orcabot' }] }

  test('with none of the lists set, everything wakes as before', () => {
    assert.equal(kind(message(mention)), 'mention')
    assert.equal(kind(message(mention), config({ allowedUsers: new Set(), allowedRoles: new Set(), blockedUsers: new Set() })), 'mention')
  })

  test('onlyInThreads wakes only inside a thread and never touches DMs', () => {
    const only = config({ onlyInThreads: true })
    assert.equal(kind(message(mention), only), null)
    assert.equal(kind(message({ ...mention, channel_type: 11 }), only), 'mention')
    assert.equal(kind(message({ guild_id: null, channel_type: 1 }), only), 'dm')
  })

  test('allowedUsers and allowedRoles: listed user or listed role passes, others do not', () => {
    const cfg = config({ allowedUsers: new Set(['5']), allowedRoles: new Set(['r1']) })
    assert.equal(kind(message(mention), cfg), null)
    assert.equal(kind(message({ ...mention, author: { id: '5', username: 'x' } }), cfg), 'mention')
    assert.equal(kind(message({ ...mention, member: { roles: ['r9', 'r1'] } }), cfg), 'mention')
    assert.equal(kind(message({ ...mention, member: { roles: ['r9'] } }), cfg), null)
    assert.equal(kind(message({ ...mention, member: null }), cfg), null)
    // Roles alone, users alone.
    assert.equal(kind(message({ ...mention, member: { roles: ['r1'] } }), config({ allowedRoles: new Set(['r1']) })), 'mention')
    assert.equal(kind(message(mention), config({ allowedUsers: new Set(['5']) })), null)
  })

  test('the lists do not touch DMs; blockedUsers does, and wins over an allow-list', () => {
    const dm = message({ guild_id: null, channel_type: 1 })
    assert.equal(kind(dm, config({ allowedUsers: new Set(['5']) })), 'dm')
    assert.equal(kind(dm, config({ blockedUsers: new Set(['1']) })), null)
    assert.equal(kind(message(mention), config({ allowedUsers: new Set(['1']), blockedUsers: new Set(['1']) })), null)
    assert.equal(kind(message(mention), config({ blockedUsers: new Set(['2']) })), 'mention')
  })
})

describe('classifyMessage', () => {
  test('a mention wakes the bot with the mention stripped from the text', () => {
    const wake = classifyMessage(
      message({ content: '<@100>   can you  check this?', mentions: [{ id: BOT, username: 'orcabot' }] }),
      config()
    )
    assert.equal(wake?.kind, 'mention')
    assert.equal(wake?.text, 'can you check this?')
    assert.equal(kind(message({ content: 'hey <@!100>' })), 'mention')
  })

  test('DMs wake the bot unless turned off, even outside allowedChannels', () => {
    const dm = message({ guild_id: null, channel_type: 1, channel_id: '700' })
    assert.equal(kind(dm), 'dm')
    assert.equal(kind(message({ guild_id: undefined, channel_type: undefined })), 'dm')
    assert.equal(kind(dm, config({ allowedChannels: new Set(['200']) })), 'dm')
    assert.equal(kind(dm, config({ respondToDMs: false })), null)
  })

  test('dmAllowedUsers lets only listed authors wake the bot by DM; an empty list lets nobody', () => {
    const dmFrom = (authorId: string) =>
      message({ guild_id: null, channel_type: 1, channel_id: '700', author: { id: authorId, username: 'x' } })
    const allowed = config({ dmAllowedUsers: new Set(['1']) })
    assert.equal(kind(dmFrom('1'), allowed), 'dm')
    assert.equal(kind(dmFrom('2'), allowed), null)
    assert.equal(kind(dmFrom('1'), config({ dmAllowedUsers: new Set() })), null)
    assert.equal(kind(dmFrom('1'), config({ respondToDMs: false, dmAllowedUsers: new Set(['1']) })), null)
    // The list is about DMs only: a mention in a channel from someone unlisted still wakes the bot.
    assert.equal(kind(message({ author: { id: '2', username: 'x' }, content: '<@100> hi' }), allowed), 'mention')
  })

  test('a reply to the bot wakes it; a reply to someone else does not', () => {
    const replyTo = (authorId: string) =>
      message({
        referenced_message: { id: '399', channel_id: '200', author: { id: authorId, username: 'x' }, content: '' }
      })
    assert.equal(kind(replyTo(BOT)), 'reply')
    assert.equal(kind(replyTo('2')), null)
  })

  test('only followed threads wake without a mention', () => {
    assert.equal(kind(message({ channel_id: '300', channel_type: 11 })), 'thread')
    assert.equal(kind(message({ channel_id: '301', channel_type: 11 })), null)
    assert.equal(kind(message({ channel_id: '300', channel_type: 0 })), null)
  })

  test('own messages, bots and webhooks are ignored; bots pass when ignoreBots is off', () => {
    const mention = { content: '<@100> hi' }
    assert.equal(kind(message({ ...mention, author: { id: BOT, username: 'orcabot' } })), null)
    assert.equal(kind(message({ ...mention, author: { id: '2', username: 'other', bot: true } })), null)
    assert.equal(kind(message({ ...mention, webhook_id: '55' })), null)
    assert.equal(
      kind(message({ ...mention, author: { id: '2', username: 'other', bot: true } }), config({ ignoreBots: false })),
      'mention'
    )
    assert.equal(
      kind(message({ ...mention, author: { id: BOT, username: 'orcabot' } }), config({ ignoreBots: false })),
      null
    )
  })

  test('allowedChannels drops mentions elsewhere; plain chatter never wakes', () => {
    const cfg = config({ allowedChannels: new Set(['201']) })
    assert.equal(kind(message({ content: '<@100> hi' }), cfg), null)
    assert.equal(kind(message({ channel_id: '201', content: '<@100> hi' }), cfg), 'mention')
    assert.equal(kind(message()), null)
  })
})

describe('RecentIds', () => {
  test('reports the first sighting only and forgets the oldest past its size', () => {
    const recent = new RecentIds(2)
    assert.equal(recent.add('a'), true)
    assert.equal(recent.add('a'), false)
    recent.add('b')
    recent.add('c')
    assert.equal(recent.add('a'), true)
    assert.equal(recent.add('c'), false)
  })
})
