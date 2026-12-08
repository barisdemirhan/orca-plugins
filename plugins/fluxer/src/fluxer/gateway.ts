// Fluxer gateway client: Hello/Identify/Resume, heartbeats with zombie detection, op7/op9 and
// close-code handling, and backoff reconnects. The socket and timers are injected for tests.
import type { ReadyEvent } from './types'

export const GATEWAY_VERSION = 1
export const RESUME_WINDOW_MS = 60_000
const RECONNECT_INITIAL_MS = 1000
const RECONNECT_MAX_MS = 45_000
const RATE_LIMITED_MIN_MS = 15_000

export const Op = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  Resume: 6,
  Reconnect: 7,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11
} as const

/** After these the token or setup must change; reconnecting would only fail again. */
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012])
/** The session is gone; the next connection identifies again. */
const SESSION_ENDING_CODES = new Set([1000, 1001, 4009])

export type SocketLike = {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
  onerror: ((event: unknown) => void) | null
}

export type SocketFactory = (url: string) => SocketLike

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now()
}

export type GatewayState =
  | 'connecting'
  | 'identifying'
  | 'resuming'
  | 'ready'
  | 'reconnecting'
  | 'stopped'
  | 'failed'

export type GatewayOptions = {
  url: string
  token: string
  createSocket: SocketFactory
  onDispatch: (event: string, data: unknown) => void
  onState?: (state: GatewayState, detail?: string) => void
  timers?: Timers
  random?: () => number
}

type Payload = { op: number; d?: unknown; s?: number | null; t?: string | null }

export function gatewayUrl(base: string): string {
  const url = new URL(base)
  url.searchParams.set('v', String(GATEWAY_VERSION))
  url.searchParams.set('encoding', 'json')
  return url.toString()
}

export class FluxerGateway {
  private socket: SocketLike | null = null
  private sessionId: string | null = null
  private resumeUrl: string | null = null
  private seq: number | null = null
  private closedAt = 0
  private heartbeatTimer: unknown = null
  private heartbeatInterval = 0
  private acked = true
  private reconnectTimer: unknown = null
  private attempts = 0
  private stopped = true
  private resuming = false
  private currentState: GatewayState = 'stopped'
  readonly timers: Timers
  private readonly random: () => number

  constructor(private readonly options: GatewayOptions) {
    this.timers = options.timers ?? realTimers
    this.random = options.random ?? Math.random
  }

  get state(): GatewayState {
    return this.currentState
  }

  get session(): string | null {
    return this.sessionId
  }

  start(): void {
    if (!this.stopped) {
      return
    }
    this.stopped = false
    this.attempts = 0
    this.connect()
  }

  /** Ends the session (1000), so Fluxer shows the bot offline at once. */
  stop(): void {
    this.stopped = true
    this.clearTimers()
    this.sessionId = null
    this.seq = null
    const socket = this.socket
    this.socket = null
    if (socket) {
      this.detach(socket)
      socket.close(1000, 'stopped')
    }
    this.setState('stopped')
  }

  private connect(): void {
    this.clearTimers()
    if (this.sessionId && this.timers.now() - this.closedAt > RESUME_WINDOW_MS && this.closedAt) {
      this.sessionId = null
      this.seq = null
    }
    this.resuming = this.sessionId !== null
    const base = this.resuming && this.resumeUrl ? this.resumeUrl : this.options.url
    this.setState('connecting')
    let socket: SocketLike
    try {
      socket = this.options.createSocket(gatewayUrl(base))
    } catch (error) {
      this.scheduleReconnect(`socket failed: ${String(error)}`)
      return
    }
    this.socket = socket
    socket.onmessage = (event) => this.onMessage(event.data)
    socket.onclose = (event) => this.onClose(socket, event.code, event.reason)
    socket.onerror = () => {}
  }

  private onMessage(raw: unknown): void {
    let payload: Payload
    try {
      payload = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as Payload
    } catch {
      return
    }
    if (typeof payload.s === 'number') {
      this.seq = payload.s
    }
    switch (payload.op) {
      case Op.Hello:
        this.onHello(payload.d)
        return
      case Op.HeartbeatAck:
        this.acked = true
        return
      case Op.Heartbeat:
        this.sendHeartbeat()
        return
      case Op.Reconnect:
        this.reconnect(4000, 'server asked to reconnect')
        return
      case Op.InvalidSession:
        this.sessionId = null
        this.seq = null
        this.reconnect(4000, 'invalid session', 1000 + this.random() * 4000)
        return
      case Op.Dispatch:
        this.onDispatch(payload.t ?? '', payload.d)
        return
      default:
        return
    }
  }

  private onHello(data: unknown): void {
    const interval = (data as { heartbeat_interval?: unknown } | null)?.heartbeat_interval
    this.heartbeatInterval = typeof interval === 'number' && interval > 0 ? interval : 41_250
    this.acked = true
    this.scheduleHeartbeat(this.heartbeatInterval * this.random())
    if (this.resuming && this.sessionId) {
      this.setState('resuming')
      this.send({
        op: Op.Resume,
        d: { token: this.options.token, session_id: this.sessionId, seq: this.seq }
      })
      return
    }
    this.setState('identifying')
    this.send({
      op: Op.Identify,
      d: {
        token: this.options.token,
        properties: { os: platformName(), browser: 'Orca Fluxer plugin', device: 'orca' },
        ignored_events: ['TYPING_START', 'PRESENCE_UPDATE']
      }
    })
  }

  private onDispatch(event: string, data: unknown): void {
    if (event === 'READY') {
      const ready = data as ReadyEvent
      this.sessionId = ready.session_id
      this.resumeUrl = ready.resume_gateway_url ?? null
      this.attempts = 0
      this.setState('ready')
    } else if (event === 'RESUMED') {
      this.attempts = 0
      this.setState('ready')
    }
    try {
      this.options.onDispatch(event, data)
    } catch {
      // A listener's bug must not take the connection down.
    }
  }

  private onClose(socket: SocketLike, code: number, reason: string): void {
    if (socket !== this.socket) {
      return
    }
    this.socket = null
    this.clearTimers()
    this.closedAt = this.timers.now()
    if (this.stopped) {
      return
    }
    if (code === 4004 && this.resuming) {
      this.sessionId = null
      this.seq = null
    } else if (FATAL_CLOSE_CODES.has(code)) {
      this.stopped = true
      this.sessionId = null
      this.setState('failed', closeDetail(code, reason))
      return
    }
    if (SESSION_ENDING_CODES.has(code)) {
      this.sessionId = null
      this.seq = null
    }
    this.scheduleReconnect(closeDetail(code, reason), code === 4008 ? RATE_LIMITED_MIN_MS : 0)
  }

  /** Closes on purpose with a resumable code and connects again after `delay`. */
  private reconnect(code: number, detail: string, delay = 0): void {
    const socket = this.socket
    this.socket = null
    this.clearTimers()
    this.closedAt = this.timers.now()
    if (socket) {
      this.detach(socket)
      socket.close(code, detail)
    }
    this.setState('reconnecting', detail)
    this.reconnectTimer = this.timers.setTimeout(() => this.connect(), delay)
  }

  private scheduleReconnect(detail: string, minimum = 0): void {
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 1.5 ** this.attempts)
    const delay = Math.max(minimum, Math.min(RECONNECT_MAX_MS, base * (0.75 + this.random() * 0.5)))
    this.attempts += 1
    this.setState('reconnecting', detail)
    this.reconnectTimer = this.timers.setTimeout(() => this.connect(), delay)
  }

  private scheduleHeartbeat(delay: number): void {
    this.heartbeatTimer = this.timers.setTimeout(() => {
      if (!this.acked) {
        this.reconnect(4000, 'heartbeat not acknowledged')
        return
      }
      this.sendHeartbeat()
      this.scheduleHeartbeat(this.heartbeatInterval)
    }, delay)
  }

  private sendHeartbeat(): void {
    this.acked = false
    this.send({ op: Op.Heartbeat, d: this.seq })
  }

  private send(payload: Payload): void {
    try {
      this.socket?.send(JSON.stringify(payload))
    } catch {
      // The close handler reconnects.
    }
  }

  private detach(socket: SocketLike): void {
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      this.timers.clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private setState(state: GatewayState, detail?: string): void {
    this.currentState = state
    this.options.onState?.(state, detail)
  }
}

function closeDetail(code: number, reason: string): string {
  return reason ? `closed ${code}: ${reason}` : `closed ${code}`
}

function platformName(): string {
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform
  return platform ?? 'unknown'
}
