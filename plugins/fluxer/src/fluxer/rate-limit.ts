// Client-side pacing for the Fluxer REST API: a global window, per-route buckets learned from
// X-RateLimit-* headers, and static windows for routes with documented limits.

export type Clock = {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, Math.max(0, ms))
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(signal?.reason ?? new Error('aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
}

/** At most `limit` takes in any `windowMs`. */
export class SlidingWindow {
  private stamps: number[] = []

  constructor(
    private readonly limit: number,
    private readonly windowMs: number
  ) {}

  /** Milliseconds until a take would succeed; 0 when it would now. */
  waitMs(now: number): number {
    this.stamps = this.stamps.filter((stamp) => stamp > now - this.windowMs)
    if (this.stamps.length < this.limit) {
      return 0
    }
    return this.stamps[0]! + this.windowMs - now
  }

  record(now: number): void {
    this.stamps.push(now)
  }
}

export const GLOBAL_LIMIT = { limit: 50, windowMs: 1000 }
/** Documented per-channel limit for sending messages. */
export const MESSAGE_SEND_LIMIT = { limit: 20, windowMs: 10_000 }
export const REACTION_LIMIT = { limit: 30, windowMs: 10_000 }

type Bucket = { remaining: number; resetAt: number }

const MAX_TRACKED_ROUTES = 2000

/**
 * Route key with only the channel kept as the major parameter, so `/channels/1/messages/2` and
 * `/channels/1/messages/3` share a bucket.
 */
export function routeKey(method: string, path: string): string {
  const parts = path.split('?')[0]!.split('/')
  const normalized = parts.map((part, index) =>
    parts[index - 1] !== 'channels' && /^\d+$/.test(part) ? ':id' : part
  )
  const reactionIndex = normalized.indexOf('reactions')
  if (reactionIndex !== -1 && normalized.length > reactionIndex + 1) {
    normalized[reactionIndex + 1] = ':emoji'
  }
  return `${method.toUpperCase()} ${normalized.join('/')}`
}

export class RateLimiter {
  private readonly global = new SlidingWindow(GLOBAL_LIMIT.limit, GLOBAL_LIMIT.windowMs)
  private readonly statics = new Map<string, SlidingWindow>()
  private readonly buckets = new Map<string, Bucket>()
  private globalResetAt = 0

  constructor(private readonly clock: Clock = realClock) {}

  /** Waits until a request on `route` may go out, then counts it. */
  async acquire(route: string, signal?: AbortSignal): Promise<void> {
    const staticWindow = this.staticWindow(route)
    for (;;) {
      const now = this.clock.now()
      const bucket = this.buckets.get(route)
      const bucketWait = bucket && bucket.remaining <= 0 ? bucket.resetAt - now : 0
      const wait = Math.max(
        this.globalResetAt - now,
        bucketWait,
        this.global.waitMs(now),
        staticWindow?.waitMs(now) ?? 0
      )
      if (wait <= 0) {
        this.global.record(now)
        staticWindow?.record(now)
        if (bucket && bucket.remaining > 0) {
          bucket.remaining -= 1
        }
        return
      }
      await this.clock.sleep(wait, signal)
    }
  }

  /** Learns the route's bucket from response headers. */
  update(route: string, headers: Headers): void {
    const remaining = Number(headers.get('x-ratelimit-remaining'))
    const resetAfter = Number(headers.get('x-ratelimit-reset-after'))
    if (!headers.has('x-ratelimit-remaining') || !Number.isFinite(remaining)) {
      return
    }
    const resetAt = this.clock.now() + (Number.isFinite(resetAfter) ? resetAfter * 1000 : 1000)
    this.buckets.delete(route)
    this.buckets.set(route, { remaining, resetAt })
    if (this.buckets.size > MAX_TRACKED_ROUTES) {
      const oldest = this.buckets.keys().next().value
      if (oldest !== undefined) {
        this.buckets.delete(oldest)
      }
    }
  }

  /** A 429: blocks the route, or everything when `global`. */
  limited(route: string, retryAfterMs: number, global: boolean): void {
    const until = this.clock.now() + retryAfterMs
    if (global) {
      this.globalResetAt = Math.max(this.globalResetAt, until)
      return
    }
    this.buckets.set(route, { remaining: 0, resetAt: until })
  }

  private staticWindow(route: string): SlidingWindow | undefined {
    const limit = route.startsWith('POST ') && route.endsWith('/messages')
      ? MESSAGE_SEND_LIMIT
      : route.includes('/reactions/')
        ? REACTION_LIMIT
        : undefined
    if (!limit) {
      return undefined
    }
    let window = this.statics.get(route)
    if (!window) {
      window = new SlidingWindow(limit.limit, limit.windowMs)
      this.statics.set(route, window)
    }
    return window
  }
}
