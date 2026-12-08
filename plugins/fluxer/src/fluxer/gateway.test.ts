import { assert, describe, test } from 'orca/testing'
import { FluxerGateway, Op, type GatewayState, type SocketLike, type Timers } from './gateway'

class FakeTimers implements Timers {
  time = 0
  private nextId = 1
  queue: { id: number; at: number; ms: number; fn: () => void }[] = []

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++
    this.queue.push({ id, at: this.time + ms, ms, fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((entry) => entry.id !== handle)
  }

  now(): number {
    return this.time
  }

  /** Runs every timer due within `ms`, in order. */
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.queue.filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) {
        break
      }
      this.queue = this.queue.filter((entry) => entry !== due)
      this.time = due.at
      due.fn()
    }
    this.time = end
  }

  pendingDelays(): number[] {
    return this.queue.map((entry) => entry.ms)
  }
}

class FakeSocket implements SocketLike {
  sent: { op: number; d?: unknown }[] = []
  closed: { code?: number; reason?: string } | null = null
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { op: number; d?: unknown })
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
  }

  server(payload: { op: number; d?: unknown; s?: number | null; t?: string | null }): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  serverClose(code: number, reason = ''): void {
    this.onclose?.({ code, reason })
  }
}

function setup() {
  const timers = new FakeTimers()
  const sockets: FakeSocket[] = []
  const states: { state: GatewayState; detail?: string }[] = []
  const dispatches: { event: string; data: unknown }[] = []
  const gateway = new FluxerGateway({
    url: 'wss://gateway.example.test',
    token: 'test-token',
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    onDispatch: (event, data) => dispatches.push({ event, data }),
    onState: (state, detail) => states.push({ state, detail }),
    timers,
    random: () => 0.5
  })
  const last = (): FakeSocket => sockets[sockets.length - 1]!
  /** HELLO, then READY with a session and a resume URL. */
  const ready = (session = 'sess-1'): void => {
    last().server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    last().server({
      op: Op.Dispatch,
      t: 'READY',
      s: 1,
      d: {
        session_id: session,
        user: { id: '100', username: 'orcabot', bot: true },
        resume_gateway_url: 'wss://resume.example.test'
      }
    })
  }
  return { gateway, timers, sockets, states, dispatches, last, ready }
}

describe('FluxerGateway', () => {
  test('HELLO answers with IDENTIFY, READY makes it ready and dispatches reach the listener', () => {
    const { gateway, sockets, last, dispatches } = setup()
    gateway.start()
    assert.equal(sockets.length, 1)
    assert.equal(last().url, 'wss://gateway.example.test/?v=1&encoding=json')
    last().server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    assert.deepEqual(last().sent[0], {
      op: Op.Identify,
      d: {
        token: 'test-token',
        properties: { os: process.platform, browser: 'Orca Fluxer plugin', device: 'orca' },
        ignored_events: ['TYPING_START', 'PRESENCE_UPDATE']
      }
    })
    assert.equal(gateway.state, 'identifying')
    last().server({
      op: Op.Dispatch,
      t: 'READY',
      s: 1,
      d: { session_id: 'sess-1', user: { id: '100', username: 'orcabot' } }
    })
    last().server({ op: Op.Dispatch, t: 'MESSAGE_CREATE', s: 2, d: { id: '400' } })
    assert.equal(gateway.state, 'ready')
    assert.equal(gateway.session, 'sess-1')
    assert.deepEqual(
      dispatches.map((entry) => entry.event),
      ['READY', 'MESSAGE_CREATE']
    )
  })

  test('heartbeats carry the last sequence and an ack keeps the same socket', () => {
    const { gateway, timers, sockets, last, ready } = setup()
    gateway.start()
    ready()
    last().server({ op: Op.Dispatch, t: 'MESSAGE_CREATE', s: 7, d: {} })
    // First beat is jittered: interval * random() = 20 s.
    timers.advance(20_000)
    assert.deepEqual(last().sent.at(-1), { op: Op.Heartbeat, d: 7 })
    last().server({ op: Op.HeartbeatAck })
    timers.advance(40_000)
    assert.deepEqual(last().sent.at(-1), { op: Op.Heartbeat, d: 7 })
    assert.equal(sockets.length, 1)
    assert.equal(last().closed, null)
  })

  test('a missing heartbeat ack drops the zombie socket and resumes on the resume URL', () => {
    const { gateway, timers, sockets, ready } = setup()
    gateway.start()
    ready()
    sockets[0]!.server({ op: Op.Dispatch, t: 'MESSAGE_CREATE', s: 5, d: {} })
    timers.advance(20_000)
    // No ack before the next beat is due.
    timers.advance(40_000)
    assert.deepEqual(sockets[0]!.closed, { code: 4000, reason: 'heartbeat not acknowledged' })
    assert.equal(sockets.length, 2)
    assert.equal(sockets[1]!.url, 'wss://resume.example.test/?v=1&encoding=json')
    sockets[1]!.server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    assert.deepEqual(sockets[1]!.sent[0], {
      op: Op.Resume,
      d: { token: 'test-token', session_id: 'sess-1', seq: 5 }
    })
    assert.equal(gateway.state, 'resuming')
    sockets[1]!.server({ op: Op.Dispatch, t: 'RESUMED', s: 6, d: {} })
    assert.equal(gateway.state, 'ready')
  })

  test('op 7 reconnects at once and resumes the session', () => {
    const { gateway, timers, sockets, ready } = setup()
    gateway.start()
    ready()
    sockets[0]!.server({ op: Op.Reconnect })
    assert.equal(sockets[0]!.closed?.code, 4000)
    assert.equal(gateway.state, 'reconnecting')
    timers.advance(0)
    assert.equal(sockets.length, 2)
    sockets[1]!.server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    assert.equal(sockets[1]!.sent[0]!.op, Op.Resume)
  })

  for (const resumable of [false, true]) {
    test(`op 9 (d: ${resumable}) drops the session and identifies again after a 1–5 s wait`, () => {
      const { gateway, timers, sockets, ready } = setup()
      gateway.start()
      ready()
      sockets[0]!.server({ op: Op.InvalidSession, d: resumable })
      assert.equal(gateway.session, null)
      timers.advance(2999)
      assert.equal(sockets.length, 1)
      timers.advance(1)
      assert.equal(sockets.length, 2)
      assert.equal(sockets[1]!.url, 'wss://gateway.example.test/?v=1&encoding=json')
      sockets[1]!.server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
      assert.equal(sockets[1]!.sent[0]!.op, Op.Identify)
    })
  }

  test('fatal close codes stop reconnecting for good', () => {
    for (const code of [4004, 4010, 4011, 4012]) {
      const { gateway, timers, sockets, states, ready } = setup()
      gateway.start()
      ready()
      sockets[0]!.serverClose(code, 'nope')
      timers.advance(10 * 60_000)
      assert.equal(sockets.length, 1, `code ${code}`)
      assert.equal(gateway.state, 'failed')
      assert.deepEqual(states.at(-1), { state: 'failed', detail: `closed ${code}: nope` })
    }
  })

  test('4004 while resuming identifies afresh instead of failing', () => {
    const { gateway, timers, sockets, ready } = setup()
    gateway.start()
    ready()
    sockets[0]!.server({ op: Op.Reconnect })
    timers.advance(0)
    sockets[1]!.server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    sockets[1]!.serverClose(4004)
    timers.advance(60_000)
    assert.equal(sockets.length, 3)
    sockets[2]!.server({ op: Op.Hello, d: { heartbeat_interval: 40_000 } })
    assert.equal(sockets[2]!.sent[0]!.op, Op.Identify)
  })

  test('reconnect backoff grows by 1.5x up to 45 s, waits 15 s after 4008, and READY resets it', () => {
    const { gateway, timers, sockets, last, ready } = setup()
    gateway.start()
    const delays: number[] = []
    for (let index = 0; index < 12; index += 1) {
      last().serverClose(1006)
      delays.push(...timers.pendingDelays())
      timers.advance(60_000)
    }
    assert.deepEqual(
      delays,
      [1000, 1500, 2250, 3375, 5062.5, 7593.75, 11390.625, 17085.9375, 25628.90625, 38443.359375, 45000, 45000]
    )
    ready()
    last().serverClose(4008)
    assert.deepEqual(timers.pendingDelays(), [15_000])
    timers.advance(15_000)
    last().serverClose(1006)
    assert.deepEqual(timers.pendingDelays(), [1500])
    assert.equal(sockets.length, 14)
  })

  test('stop closes with 1000 and no reconnect follows', () => {
    const { gateway, timers, sockets, ready } = setup()
    gateway.start()
    ready()
    gateway.stop()
    assert.deepEqual(sockets[0]!.closed, { code: 1000, reason: 'stopped' })
    timers.advance(10 * 60_000)
    assert.equal(sockets.length, 1)
    assert.equal(gateway.state, 'stopped')
  })
})
