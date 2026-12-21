// Small Fluxer REST client: bot auth, client-side pacing, 429 retry_after and safe retries.
import type { FetchLike } from './instance'
import { RateLimiter, realClock, routeKey, type Clock } from './rate-limit'
import type { FluxerChannel, FluxerMessage, FluxerUser } from './types'

export const API_VERSION = 'v1'
const MAX_RATE_LIMIT_RETRIES = 3
const MAX_SERVER_RETRIES = 2
const MAX_RETRY_AFTER_MS = 60_000

export class FluxerHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly retryAfterMs?: number
  ) {
    super(message)
    this.name = 'FluxerHttpError'
  }
}

/** Fluxer's RichEmbedRequest (title ≤256, description ≤4096, ≤25 fields, color 0–0xFFFFFF). */
export type RichEmbed = {
  title?: string
  description?: string
  url?: string
  color?: number
  timestamp?: string
  author?: { name: string; url?: string; icon_url?: string }
  footer?: { text: string; icon_url?: string }
  image?: { url: string; description?: string }
  thumbnail?: { url: string; description?: string }
  fields?: { name: string; value: string; inline?: boolean }[]
}

export type UploadFile = { filename: string; data: Uint8Array; contentType?: string }

export type RequestOptions = {
  body?: unknown
  query?: Record<string, string | number | undefined>
  files?: UploadFile[]
  /** Safe to send again after a network error or 5xx (GET, PUT, DELETE, a POST with a nonce). */
  idempotent?: boolean
  signal?: AbortSignal
}

export type FluxerRestOptions = {
  api: string
  token: string
  fetch: FetchLike
  clock?: Clock
  limiter?: RateLimiter
}

export function encodeEmoji(emoji: string): string {
  const custom = /^<?a?:?([\w~-]+):(\d+)>?$/.exec(emoji.trim())
  return encodeURIComponent(custom ? `${custom[1]}:${custom[2]}` : emoji.trim())
}

function retryAfterMs(response: Response, body: unknown): number {
  const fromBody = (body as { retry_after?: unknown } | null)?.retry_after
  const seconds =
    typeof fromBody === 'number' ? fromBody : Number(response.headers.get('retry-after') ?? '1')
  return Math.min(Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : 1000), MAX_RETRY_AFTER_MS)
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204) {
    return null
  }
  const text = await response.text()
  if (text === '') {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export class FluxerRest {
  readonly limiter: RateLimiter
  private readonly clock: Clock

  constructor(private readonly options: FluxerRestOptions) {
    this.clock = options.clock ?? realClock
    this.limiter = options.limiter ?? new RateLimiter(this.clock)
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const route = routeKey(method, path)
    const idempotent = options.idempotent ?? method !== 'POST'
    let rateRetries = 0
    let serverRetries = 0
    for (;;) {
      await this.limiter.acquire(route, options.signal)
      let response: Response
      try {
        response = await this.options.fetch(this.url(path, options.query), {
          method,
          headers: this.headers(options),
          body: this.body(options),
          signal: options.signal
        })
      } catch (error) {
        if (options.signal?.aborted || !idempotent || serverRetries >= MAX_SERVER_RETRIES) {
          throw error
        }
        serverRetries += 1
        await this.clock.sleep(500 * serverRetries, options.signal)
        continue
      }
      this.limiter.update(route, response.headers)
      const body = await readBody(response)
      if (response.ok) {
        return body as T
      }
      const code = (body as { code?: unknown } | null)?.code
      const message = (body as { message?: unknown } | null)?.message
      if (response.status === 429) {
        const wait = retryAfterMs(response, body)
        const global = (body as { global?: unknown } | null)?.global === true
        this.limiter.limited(route, wait, global)
        if (rateRetries < MAX_RATE_LIMIT_RETRIES) {
          rateRetries += 1
          continue
        }
        throw new FluxerHttpError(429, 'RATE_LIMITED', 'Fluxer rate limit', wait)
      }
      if (response.status >= 500 && idempotent && serverRetries < MAX_SERVER_RETRIES) {
        serverRetries += 1
        await this.clock.sleep(500 * serverRetries, options.signal)
        continue
      }
      throw new FluxerHttpError(
        response.status,
        typeof code === 'string' ? code : undefined,
        typeof message === 'string' ? message : `Fluxer API answered HTTP ${response.status}`
      )
    }
  }

  getCurrentUser(signal?: AbortSignal): Promise<FluxerUser> {
    return this.request('GET', '/users/@me', { signal })
  }

  getChannel(channelId: string): Promise<FluxerChannel> {
    return this.request('GET', `/channels/${channelId}`)
  }

  getMessages(
    channelId: string,
    query: { limit?: number; before?: string; after?: string; around?: string } = {}
  ): Promise<FluxerMessage[]> {
    return this.request('GET', `/channels/${channelId}/messages`, { query })
  }

  getMessage(channelId: string, messageId: string): Promise<FluxerMessage> {
    return this.request('GET', `/channels/${channelId}/messages/${messageId}`)
  }

  createMessage(
    channelId: string,
    message: {
      content?: string
      replyTo?: string
      nonce?: string
      files?: UploadFile[]
      embeds?: RichEmbed[]
    }
  ): Promise<FluxerMessage> {
    const nonce = message.nonce ?? createNonce()
    const body: Record<string, unknown> = {
      content: message.content ?? '',
      nonce,
      allowed_mentions: { parse: ['users'], replied_user: true }
    }
    if (message.replyTo) {
      body.message_reference = { message_id: message.replyTo, channel_id: channelId }
    }
    if (message.embeds?.length) body.embeds = message.embeds
    if (message.files?.length) {
      body.attachments = message.files.map((file, index) => ({ id: index, filename: file.filename }))
    }
    return this.request('POST', `/channels/${channelId}/messages`, {
      body,
      files: message.files,
      idempotent: true
    })
  }

  /** Shows the bot's "typing…" indicator in a channel for ~10 seconds. */
  typing(channelId: string): Promise<null> {
    return this.request('POST', `/channels/${channelId}/typing`)
  }

  editMessage(channelId: string, messageId: string, content: string): Promise<FluxerMessage> {
    return this.request('PATCH', `/channels/${channelId}/messages/${messageId}`, {
      body: { content }
    })
  }

  deleteMessage(channelId: string, messageId: string): Promise<null> {
    return this.request('DELETE', `/channels/${channelId}/messages/${messageId}`)
  }

  addReaction(channelId: string, messageId: string, emoji: string): Promise<null> {
    return this.request(
      'PUT',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeEmoji(emoji)}/@me`
    )
  }

  removeReaction(channelId: string, messageId: string, emoji: string): Promise<null> {
    return this.request(
      'DELETE',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeEmoji(emoji)}/@me`
    )
  }

  createThread(channelId: string, messageId: string, name: string): Promise<FluxerChannel> {
    return this.request('POST', `/channels/${channelId}/messages/${messageId}/threads`, {
      body: { name: name.slice(0, 100) }
    })
  }

  /** Opens (or finds) the DM channel with a user. */
  openDm(userId: string): Promise<FluxerChannel> {
    return this.request('POST', '/users/@me/channels', { body: { recipient_id: userId } })
  }

  leaveThread(threadId: string): Promise<null> {
    return this.request('DELETE', `/channels/${threadId}/thread-members/@me`)
  }

  private url(path: string, query?: RequestOptions['query']): string {
    const url = new URL(`${this.options.api}/${API_VERSION}${path}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }

  private headers(options: RequestOptions): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bot ${this.options.token}`,
      accept: 'application/json'
    }
    if (options.body !== undefined && !options.files?.length) {
      headers['content-type'] = 'application/json'
    }
    return headers
  }

  private body(options: RequestOptions): BodyInit | undefined {
    if (options.files?.length) {
      const form = new FormData()
      form.set('payload_json', JSON.stringify(options.body ?? {}))
      options.files.forEach((file, index) => {
        const blob = new Blob([file.data as BlobPart], {
          type: file.contentType ?? 'application/octet-stream'
        })
        form.set(`files[${index}]`, blob, file.filename)
      })
      return form
    }
    return options.body === undefined ? undefined : JSON.stringify(options.body)
  }
}

/** A snowflake-shaped nonce, so a resend after a lost answer is not posted twice. */
export function createNonce(): string {
  const random = Math.floor(Math.random() * 4_194_304)
  return ((BigInt(Date.now() - 1_420_070_400_000) << 22n) | BigInt(random)).toString()
}
