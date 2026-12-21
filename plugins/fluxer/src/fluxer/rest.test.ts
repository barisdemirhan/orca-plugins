import { assert, describe, test } from 'orca/testing'
import { discoverInstance, normalizeServerUrl, type FetchLike } from './instance'
import { RateLimiter, routeKey, type Clock } from './rate-limit'
import { FluxerHttpError, FluxerRest } from './rest'

function fakeClock(start = 1_000_000): Clock & { slept: number[] } {
  let time = start
  const slept: number[] = []
  return {
    slept,
    now: () => time,
    sleep: async (ms) => {
      slept.push(ms)
      time += ms
    }
  }
}

type Sent = { url: string; method: string; headers: Record<string, string>; body: unknown }

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

/** A fetch that answers from `answers` in order and records each request. */
function scriptedFetch(answers: (() => Response)[]): { fetch: FetchLike; sent: Sent[] } {
  const sent: Sent[] = []
  const fetch: FetchLike = async (input, init) => {
    sent.push({
      url: input,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body
    })
    const next = answers.shift()
    if (!next) {
      throw new Error(`unexpected request ${input}`)
    }
    return next()
  }
  return { fetch, sent }
}

function client(answers: (() => Response)[]) {
  const clock = fakeClock()
  const { fetch, sent } = scriptedFetch(answers)
  const rest = new FluxerRest({ api: 'https://chat.example.test/api', token: 'test-token', fetch, clock })
  return { rest, sent, clock }
}

const message = { id: '500', channel_id: '200', author: { id: '100', username: 'orcabot' }, content: 'hi' }

describe('FluxerRest', () => {
  test('sends bot auth to the versioned API and returns the body', async () => {
    const { rest, sent } = client([() => json(200, { id: '100', username: 'orcabot' })])
    assert.deepEqual(await rest.getCurrentUser(), { id: '100', username: 'orcabot' })
    assert.equal(sent[0]!.url, 'https://chat.example.test/api/v1/users/@me')
    assert.equal(sent[0]!.headers.authorization, 'Bot test-token')
  })

  test('429 waits retry_after on that route and retries; gives up after 3 retries', async () => {
    const { rest, sent, clock } = client([
      () => json(429, { retry_after: 2.5, global: false }),
      () => json(200, [])
    ])
    assert.deepEqual(await rest.getMessages('200'), [])
    assert.equal(sent.length, 2)
    assert.deepEqual(clock.slept, [2500])

    const limited = client(Array.from({ length: 4 }, () => () => json(429, { retry_after: 1 })))
    await assert.rejects(
      limited.rest.getMessages('200'),
      (error) => error instanceof FluxerHttpError && error.status === 429 && error.retryAfterMs === 1000
    )
    assert.equal(limited.sent.length, 4)
  })

  test('5xx is retried for idempotent calls only, and a resent createMessage keeps its nonce', async () => {
    const get = client([() => json(502, { message: 'bad gateway' }), () => json(200, message)])
    assert.equal((await get.rest.getMessage('200', '500')).id, '500')
    assert.equal(get.sent.length, 2)

    const thread = client([() => json(502, { message: 'bad gateway' })])
    await assert.rejects(
      thread.rest.createThread('200', '500', 'topic'),
      (error) => error instanceof FluxerHttpError && error.status === 502
    )
    assert.equal(thread.sent.length, 1)

    const post = client([() => json(503, {}), () => json(200, message)])
    await post.rest.createMessage('200', { content: 'hello', replyTo: '400' })
    assert.equal(post.sent.length, 2)
    const first = JSON.parse(post.sent[0]!.body as string) as Record<string, unknown>
    const second = JSON.parse(post.sent[1]!.body as string) as Record<string, unknown>
    assert.match(String(first.nonce), /^\d+$/)
    assert.equal(second.nonce, first.nonce)
    assert.deepEqual(first.message_reference, { message_id: '400', channel_id: '200' })
    assert.equal(post.sent[0]!.headers['content-type'], 'application/json')
  })

  test('a network error on a non-idempotent POST is not retried', async () => {
    const clock = fakeClock()
    let calls = 0
    const rest = new FluxerRest({
      api: 'https://chat.example.test/api',
      token: 'test-token',
      clock,
      fetch: async () => {
        calls += 1
        throw new Error('socket hang up')
      }
    })
    await assert.rejects(rest.createThread('200', '500', 'topic'), /socket hang up/)
    assert.equal(calls, 1)
  })

  test('4xx throws FluxerHttpError with the API code and message, without retrying', async () => {
    const { rest, sent } = client([() => json(403, { code: 'MISSING_PERMISSIONS', message: 'Missing permissions' })])
    await assert.rejects(
      rest.editMessage('200', '500', 'x'),
      (error) =>
        error instanceof FluxerHttpError &&
        error.status === 403 &&
        error.code === 'MISSING_PERMISSIONS' &&
        error.message === 'Missing permissions'
    )
    assert.equal(sent.length, 1)
  })

  test('files go as multipart with payload_json and files[n], without a JSON content-type', async () => {
    const { rest, sent } = client([() => json(200, message)])
    await rest.createMessage('200', {
      content: 'see attached',
      nonce: '42',
      files: [{ filename: 'notes.txt', data: new TextEncoder().encode('hello file'), contentType: 'text/plain' }]
    })
    const form = sent[0]!.body
    assert.ok(form instanceof FormData)
    assert.equal(sent[0]!.headers['content-type'], undefined)
    assert.deepEqual(JSON.parse(String(form.get('payload_json'))), {
      content: 'see attached',
      nonce: '42',
      allowed_mentions: { parse: ['users'], replied_user: true },
      attachments: [{ id: 0, filename: 'notes.txt' }]
    })
    const file = form.get('files[0]') as File
    assert.equal(file.name, 'notes.txt')
    assert.equal(file.type, 'text/plain')
    assert.equal(await file.text(), 'hello file')
  })

  test('reactions encode the emoji and custom emoji collapse to name:id', async () => {
    const { rest, sent } = client([() => json(204, null), () => json(204, null)])
    await rest.addReaction('200', '500', '👀')
    await rest.removeReaction('200', '500', '<:party:123456>')
    assert.equal(sent[0]!.method, 'PUT')
    assert.equal(sent[0]!.url, 'https://chat.example.test/api/v1/channels/200/messages/500/reactions/%F0%9F%91%80/@me')
    assert.equal(sent[1]!.method, 'DELETE')
    assert.equal(sent[1]!.url, 'https://chat.example.test/api/v1/channels/200/messages/500/reactions/party%3A123456/@me')
  })
})

describe('RateLimiter', () => {
  test('route keys keep the channel and fold message ids and emoji', () => {
    assert.equal(routeKey('get', '/channels/1/messages/2'), routeKey('GET', '/channels/1/messages/3'))
    assert.notEqual(routeKey('GET', '/channels/1/messages'), routeKey('GET', '/channels/9/messages'))
    assert.equal(routeKey('PUT', '/channels/1/messages/2/reactions/%F0%9F%91%80/@me'), 'PUT /channels/1/messages/:id/reactions/:emoji/@me')
  })

  test('a route 429 blocks only that route; a global one blocks every route', async () => {
    const clock = fakeClock()
    const limiter = new RateLimiter(clock)
    limiter.limited('GET /channels/1/messages', 2000, false)
    await limiter.acquire('GET /users/@me')
    assert.deepEqual(clock.slept, [])
    await limiter.acquire('GET /channels/1/messages')
    assert.deepEqual(clock.slept, [2000])

    const globalClock = fakeClock()
    const global = new RateLimiter(globalClock)
    global.limited('GET /channels/1/messages', 3000, true)
    await global.acquire('GET /users/@me')
    assert.deepEqual(globalClock.slept, [3000])
  })

  test('X-RateLimit headers with nothing remaining hold the route until reset', async () => {
    const clock = fakeClock()
    const limiter = new RateLimiter(clock)
    limiter.update('GET /users/@me', new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '1.5' }))
    await limiter.acquire('GET /users/@me')
    assert.deepEqual(clock.slept, [1500])
  })
})

describe('instance discovery', () => {
  test('normalizeServerUrl adds https, drops trailing slashes and refuses non-http or credentials', () => {
    assert.equal(normalizeServerUrl('chat.example.test'), 'https://chat.example.test')
    assert.equal(normalizeServerUrl('  https://chat.example.test/  '), 'https://chat.example.test')
    assert.equal(normalizeServerUrl('http://localhost:8080/fluxer/'), 'http://localhost:8080/fluxer')
    assert.equal(normalizeServerUrl('ftp://chat.example.test'), null)
    assert.equal(normalizeServerUrl('https://user:pw@chat.example.test'), null)
    assert.equal(normalizeServerUrl(''), null)
  })

  test('discoverInstance reads /.well-known/fluxer and normalizes the endpoints', async () => {
    const { fetch, sent } = scriptedFetch([
      () =>
        json(200, {
          endpoints: {
            api: 'https://internal.example.test/api',
            api_public: 'https://chat.example.test/api/v1/',
            gateway: 'wss://gateway.example.test/',
            webapp: 'https://chat.example.test/',
            invite: 'https://chat.example.test/invite',
            admin: 'javascript:alert(1)'
          }
        })
    ])
    assert.deepEqual(await discoverInstance('chat.example.test/', fetch), {
      api: 'https://chat.example.test/api',
      gateway: 'wss://gateway.example.test',
      webapp: 'https://chat.example.test',
      invite: 'https://chat.example.test/invite'
    })
    assert.equal(sent[0]!.url, 'https://chat.example.test/.well-known/fluxer')
  })

  test('discoverInstance rejects an HTTP error, a non-WebSocket gateway and a bad address', async () => {
    const notFound = scriptedFetch([() => json(404, {})])
    await assert.rejects(discoverInstance('https://chat.example.test', notFound.fetch), /HTTP 404/)
    const https = scriptedFetch([
      () => json(200, { endpoints: { api: 'https://chat.example.test/api', gateway: 'https://gateway.example.test' } })
    ])
    await assert.rejects(discoverInstance('https://chat.example.test', https.fetch), /not a WebSocket/)
    const none = scriptedFetch([])
    await assert.rejects(discoverInstance('ftp://chat.example.test', none.fetch), /Not a server address/)
    assert.equal(none.sent.length, 0)
  })

  test('embeds go in the JSON body and typing is a bodiless POST that is not retried as idempotent', async () => {
    const { rest, sent } = client([() => json(200, message), () => new Response(null, { status: 204 })])
    await rest.createMessage('200', { content: '', nonce: '7', embeds: [{ title: 'Durum', color: 255 }] })
    assert.deepEqual((JSON.parse(String(sent[0]!.body)) as { embeds: unknown[] }).embeds, [{ title: 'Durum', color: 255 }])
    await rest.typing('200')
    assert.equal(sent[1]!.method, 'POST')
    assert.equal(new URL(sent[1]!.url).pathname, '/api/v1/channels/200/typing')
    assert.equal(sent[1]!.body, undefined)
  })
})
