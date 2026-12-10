import Emittery from 'emittery'
import { FakeAudioContext, FakeAudioWorkletNode } from '@gurupras/test-helpers'
import { SimplePeer } from '../index'
import { describe, test, beforeAll, beforeEach, afterEach, expect, vi } from 'vitest'

beforeAll(() => {
  global.AudioContext = FakeAudioContext as any
  global.AudioWorkletNode = FakeAudioWorkletNode as any
})

class FakePeer extends Emittery {
  peerID = ''
  destroyed = false
  streamMap = new Map()
  _remoteStreams: MediaStream[] = []
  addStream = vi.fn()
  removeStream = vi.fn()
  send = vi.fn()
  destroy = vi.fn(() => {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  })

  /** The connection fails: nobody on this side asked for it */
  fail () {
    this.destroyed = true
    return this.emit('close')
  }
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

async function create ({ myID = 'm' } = {}) {
  const socket: any = new Emittery()
  socket.id = myID
  socket.connected = true
  const sp = new SimplePeer({}, socket, 'me')
  await sp.setup()

  /** The room, as the signalling server sees it: socket ID to user */
  const room = new Map<string, string>()
  /** Every offer made, in order */
  const dials: Array<{ id: string, peer: FakePeer, resolve: () => void, reject: (e?: any) => void }> = []
  const connect = vi.fn((id: string) => new Promise((resolve, reject) => {
    const peer = new FakePeer()
    dials.push({
      id,
      peer,
      resolve: () => resolve({ peer, metadata: { userIdentifier: room.get(id) } }),
      reject: (e: any = { metadata: { code: 'ERR_CONNECTION_TIMEOUT' } }) => reject(e)
    })
  }))
  const discover = vi.fn(() => { sp.signalClient.emit('discover', [...room.keys()]) })
  Object.assign(sp.signalClient, { connect, discover, peers: () => [], destroy: vi.fn() })

  const events: Array<[string, string]> = []
  for (const name of ['close', 'peer:close', 'peer:add', 'peer:interrupted', 'peer:resumed', 'peer:gone']) {
    sp.on(name, ({ metadata }: any) => { events.push([name, metadata.userIdentifier]) })
  }
  const errors: any[] = []
  sp.on('error', (e: any) => { errors.push(e) })

  /** Join the room and connect to one user in it */
  async function connected (id: string, user: string) {
    room.set(id, user)
    await sp.discover()
    await tick()
    const dial = dials[dials.length - 1]
    dial.resolve()
    await tick()
    return dial.peer
  }

  function offer (initiator: string, user: string) {
    const peer = new FakePeer()
    let fail!: (e: any) => void
    let succeed!: () => void
    const accepted = new Promise((resolve, reject) => {
      succeed = () => resolve({ peer, metadata: { userIdentifier: user } })
      fail = reject
    })
    accepted.catch(() => {})
    const request = { initiator, metadata: { userIdentifier: user }, accept: vi.fn(() => accepted), reject: vi.fn() }
    sp.signalClient.emit('request', request as any)
    return { request, peer, succeed, fail }
  }

  return { sp, socket, room, dials, connect, discover, events, errors, connected, offer }
}

describe('Re-establishing lost connections', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // No jitter
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  test('Dials a lost peer again if it is still in the room, and no one else', async () => {
    const { sp, room, dials, connected } = await create()
    const peer = await connected('x', 'X')
    // Someone who never answers
    room.set('silent', 'S')

    await peer.fail()
    await tick(999)
    expect(dials).toHaveLength(1)
    await tick(1)
    expect(dials.map(d => d.id)).toEqual(['x', 'x'])

    dials[1].resolve()
    await tick()
    expect(sp.discoveryIDToPeer.X).toBe(dials[1].peer)
    await tick(120_000)
    expect(dials).toHaveLength(2)
  })

  test('Reports the loss and the recovery', async () => {
    const { dials, events, connected } = await create()
    const peer = await connected('x', 'X')

    await peer.fail()
    await tick()
    expect(events).toEqual([['close', 'X'], ['peer:close', 'X']])

    await tick(1000)
    dials[1].resolve()
    await tick()
    expect(events.slice(2)).toEqual([['peer:add', 'X']])
  })

  test('Does not dial a peer that has left the room', async () => {
    const { room, dials, discover, connected, events } = await create()
    const peer = await connected('x', 'X')
    room.delete('x')

    await peer.fail()
    await tick(120_000)

    expect(dials).toHaveLength(1)
    // One at join, one to find out
    expect(discover).toHaveBeenCalledTimes(2)
    expect(events[events.length - 1]).toEqual(['peer:gone', 'X'])
  })

  test('Backs off up to 30s, without reporting an error for each try', async () => {
    const { dials, errors, connected } = await create()
    const peer = await connected('x', 'X')
    await peer.fail()

    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const before = dials.length
      await tick(delay - 1)
      expect(dials).toHaveLength(before)
      await tick(1)
      expect(dials).toHaveLength(before + 1)
      dials[before].reject()
      await tick()
    }
    expect(errors).toHaveLength(0)
  })

  test('Starts the delays over only once a connection has lasted 30s', async () => {
    const { dials, connected } = await create()
    let peer = await connected('x', 'X')

    await peer.fail()
    await tick(1000)
    dials[1].resolve()
    await tick()
    peer = dials[1].peer

    await tick(29_000)
    await peer.fail()
    await tick(1999)
    expect(dials).toHaveLength(2)
    await tick(1)
    expect(dials).toHaveLength(3)
    dials[2].resolve()
    await tick(30_000)

    await dials[2].peer.fail()
    await tick(1000)
    expect(dials).toHaveLength(4)
  })

  test('Waits for the signalling socket before asking who is in the room', async () => {
    const { socket, dials, discover, connected } = await create()
    const peer = await connected('x', 'X')
    socket.connected = false

    await peer.fail()
    await tick(60_000)
    expect(discover).toHaveBeenCalledTimes(1)
    expect(dials).toHaveLength(1)

    socket.connected = true
    await tick(1000)
    expect(dials).toHaveLength(2)
  })

  test('Asks again if the server does not answer', async () => {
    const { sp, discover, dials, connected } = await create()
    const peer = await connected('x', 'X')
    const answer = discover.getMockImplementation()!
    discover.mockImplementation(() => {})

    await peer.fail()
    await tick(1000)
    expect(sp.signalClient.discover).toHaveBeenCalledTimes(2)
    discover.mockImplementation(answer)
    await tick(2000)

    expect(dials).toHaveLength(2)
  })

  test('Does not dial a peer that was never connected', async () => {
    const { sp, room, dials, errors } = await create()
    room.set('x', 'X')
    await sp.discover()
    await tick()
    dials[0].reject()
    await tick(120_000)

    expect(dials).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })

  test('Does not dial after destroy', async () => {
    const { sp, dials, discover, connected } = await create()
    const peer = await connected('x', 'X')

    await peer.fail()
    await sp.destroy()
    await tick(120_000)

    expect(dials).toHaveLength(1)
    expect(discover).toHaveBeenCalledTimes(1)
  })

  test('Does not take a replaced connection for a lost one', async () => {
    const { sp, dials, events, connected, offer } = await create()
    const old = await connected('x', 'X')

    const { peer, succeed } = offer('x', 'X')
    succeed()
    await tick(120_000)

    expect(old.destroy).toHaveBeenCalled()
    expect(sp.discoveryIDToPeer.X).toBe(peer)
    expect(dials).toHaveLength(1)
    expect(events.map(e => e[0])).not.toContain('peer:close')
  })

  test('Keeps trying when the offer that replaced a connection fails', async () => {
    const { dials, connected, offer } = await create()
    await connected('x', 'X')

    const { fail } = offer('x', 'X')
    fail({ metadata: { code: 'ERR_CONNECTION_TIMEOUT' } })
    await tick(1000)

    expect(dials.map(d => d.id)).toEqual(['x', 'x'])
  })

  test('Does not report the close of a peer another has taken over from', async () => {
    const { sp, events, connected } = await create()
    const first = await connected('x', 'X')
    const second = new FakePeer()
    await sp.setupPeer(second as any, { userIdentifier: 'X' }, 'X')

    await first.fail()
    await tick()

    expect(events).toEqual([])
    expect(sp.discoveryIDToPeer.X).toBe(second)
  })

  test('Is done once the user connects to us from a new socket', async () => {
    const { sp, room, dials, events, connected, offer } = await create()
    const old = await connected('x', 'X')
    await old.fail()
    await tick()
    room.delete('x')
    room.set('y', 'X')

    const { peer, succeed } = offer('y', 'X')
    succeed()
    await tick(120_000)

    expect(sp.discoveryIDToPeer.X).toBe(peer)
    expect(dials).toHaveLength(1)
    expect(events[events.length - 1]).toEqual(['peer:add', 'X'])
  })

  describe('A connection that goes quiet', () => {
    const ice = async (peer: any, state: string) => { await peer.emit('iceStateChange', state); await tick() }

    test('Is reported after 3s, and so is its return', async () => {
      const { events, connected } = await create()
      const peer = await connected('x', 'X')

      await ice(peer, 'disconnected')
      await tick(2999)
      expect(events).toEqual([])
      await tick(1)
      expect(events).toEqual([['peer:interrupted', 'X']])

      await ice(peer, 'connected')
      expect(events.slice(1)).toEqual([['peer:resumed', 'X']])
    })

    test('Says nothing about a blip', async () => {
      const { events, connected } = await create()
      const peer = await connected('x', 'X')

      await ice(peer, 'disconnected')
      await tick(2000)
      await ice(peer, 'connected')
      await tick(10_000)

      expect(events).toEqual([])
    })

    test('Becomes a loss, then a return, if it fails', async () => {
      const { events, dials, connected } = await create()
      const peer = await connected('x', 'X')

      await ice(peer, 'disconnected')
      await tick(3000)
      await peer.fail()
      await tick(1000)
      dials[1].resolve()
      await tick()

      expect(events.map(e => e[0])).toEqual(['peer:interrupted', 'close', 'peer:close', 'peer:add'])
    })

    test('Is over once another connection takes its place', async () => {
      const { events, connected, offer } = await create()
      const peer = await connected('x', 'X')
      await ice(peer, 'disconnected')
      await tick(3000)

      const { succeed } = offer('x', 'X')
      succeed()
      await tick()

      expect(events.map(e => e[0])).toEqual(['peer:interrupted', 'close', 'peer:add'])
    })
  })

  describe('Offers that cross', () => {
    test('The side with the lower ID turns the other offer down', async () => {
      const { sp, room, dials, offer } = await create({ myID: 'a' })
      room.set('b', 'B')
      await sp.discover()
      await tick()

      const { request } = offer('b', 'B')
      await tick()

      expect(request.reject).toHaveBeenCalledWith({ code: 'ERR_GLARE' })
      expect(request.accept).not.toHaveBeenCalled()
      dials[0].resolve()
      await tick()
      expect(sp.discoveryIDToPeer.B).toBe(dials[0].peer)
    })

    test('The side with the higher ID accepts, and keeps quiet when its own is turned down', async () => {
      const { sp, room, dials, errors, offer } = await create({ myID: 'b' })
      room.set('a', 'A')
      await sp.discover()
      await tick()

      const { request, peer, succeed } = offer('a', 'A')
      await tick()
      expect(request.accept).toHaveBeenCalled()
      dials[0].reject({ metadata: { code: 'ERR_GLARE' } })
      succeed()
      await tick(120_000)

      expect(errors).toHaveLength(0)
      expect(sp.discoveryIDToPeer.A).toBe(peer)
      expect(dials).toHaveLength(1)
    })

    test('Does not dial someone whose offer is being accepted', async () => {
      const { sp, room, dials, offer } = await create({ myID: 'a' })
      room.set('b', 'B')
      offer('b', 'B')
      await sp.discover()
      await tick()

      expect(dials).toHaveLength(0)
    })

    test('Does not dial twice, or someone already connected', async () => {
      const { sp, room, dials, connected } = await create()
      await connected('x', 'X')
      room.set('y', 'Y')

      await sp.discover()
      await sp.discover()
      await tick()

      expect(dials.map(d => d.id)).toEqual(['x', 'y'])
    })
  })
})
