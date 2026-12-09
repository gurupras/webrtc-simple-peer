import Emittery from 'emittery'
import { nanoid } from 'nanoid'
import { testForEvent, FakeAudioContext, FakeMediaStream, FakeAudioWorkletNode } from '@gurupras/test-helpers'
import { SimplePeer, wrapSocketForSignalClient, BadDataError, RequestTimedOutError, defaultOpts } from '../index'
import { VolumeMeter } from '../src/frontend/volume-meter'
import { testImplementation } from '@gurupras/abstract-webrtc/dist/test-implementation.js'
import { describe, test, beforeAll, beforeEach, expect, vi, VitestUtils, afterEach } from 'vitest'
import { Socket } from '@gurupras/simple-signal-client'

beforeAll(() => {
  global.AudioContext = FakeAudioContext as any
  global.AudioWorkletNode = FakeAudioWorkletNode as any
})

class FakePeer extends Emittery {
  _id: string
  peerID: string
  streamMap: Map<any, any>
  _backendID: string
  _remoteStreams: MediaStream[]

  constructor (_id: string = nanoid(), peerID: string = nanoid()) {
    super()
    this._id = _id
    this.peerID = peerID
    this.streamMap = new Map()
    this._backendID = nanoid()
    this._remoteStreams = []
  }

  addStream = vi.fn().mockImplementation((stream: MediaStream) => {
    this._remoteStreams.push(stream)
  })

  removeStream = vi.fn().mockImplementation((stream: MediaStream) => {
    const idx = this._remoteStreams.indexOf(stream)
    if (idx >= 0) {
      this._remoteStreams.splice(idx, 1)
    }
  })
}

interface FakeMetadata {
  userIdentifier: string
}

function generateFakeMetadata (userIdentifier: string = nanoid()): FakeMetadata {
  return {
    userIdentifier
  }
}

interface FakeSimpleSignalPeer {
  peer: FakePeer
  metadata: FakeMetadata
}

function generateFakeSimpleSignalPeer (id: string = nanoid(), userIdentifier: string = nanoid()): FakeSimpleSignalPeer {
  return {
    peer: new FakePeer(id, userIdentifier),
    metadata: generateFakeMetadata(userIdentifier)
  }
}

function mockSimpleSignalClient (sp: SimplePeer) {
  Object.assign(sp.signalClient, {
    connect: vi.fn().mockImplementation(async (peerID: string, metadata: FakeMetadata, opts: any) => {
      return generateFakeSimpleSignalPeer()
    }),
    discover: vi.fn(),
    peers: vi.fn().mockReturnValue(Object.values(sp.signalClient.peers))
  })
}

interface MockRequest {
  initiator: string
  accept: ReturnType<typeof vi.fn>
  reject: ReturnType<typeof vi.fn>
  metadata: FakeMetadata
}

function mockRequest (peer: FakePeer = new FakePeer(), metadata: FakeMetadata = generateFakeMetadata()): MockRequest {
  return {
    initiator: peer._backendID,
    accept: vi.fn().mockReturnValue({ peer, metadata }),
    reject: vi.fn(),
    metadata
  }
}

function create (opts: any = {}, socket: Emittery = new Emittery(), userIdentifier: string = nanoid()): SimplePeer {
  const simplePeer = new SimplePeer(opts, socket as any as Socket, userIdentifier)
  return simplePeer
}

describe('SimplePeer', () => {
  testImplementation(() => create() as any)

  let clock: VitestUtils
  beforeEach(() => {
    clock = vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
  })

  test('Calls setupPeer for every discovered peer', async () => {
    const simplePeer = create()
    await simplePeer.setup()
    simplePeer.setupPeer = vi.fn()
    mockSimpleSignalClient(simplePeer)
    await simplePeer.signalClient.emit('discover', [nanoid(), nanoid()])
    await clock.advanceTimersByTimeAsync(10)
    await simplePeer.lock.acquire('discoveryIDToPeer', async () => {
      expect(simplePeer.signalClient.connect).toHaveBeenCalledTimes(2)
      expect(simplePeer.setupPeer).toHaveBeenCalledTimes(2)
    })
  })

  test('Calling discovery runs signalClient discovery', async () => {
    const simplePeer = create()
    await simplePeer.setup()
    mockSimpleSignalClient(simplePeer)
    simplePeer.discover()
    expect(simplePeer.signalClient.discover).toHaveBeenCalledTimes(1)
  })

  test('Calling discovery waits until it receives response from server, handles it and then triggers discover:complete event', async () => {
    const otherPeerID = 'foobar'
    const userIdentifier = 'user'
    const simplePeer = create(undefined, undefined, userIdentifier)
    await simplePeer.setup()
    mockSimpleSignalClient(simplePeer)
    simplePeer.signalClient.discover = vi.fn().mockImplementation(async () => {
      await clock.advanceTimersByTimeAsync(300)
      simplePeer.signalClient.emit('discover', [otherPeerID])
    })
    const promise = testForEvent(simplePeer, 'discover:complete', { timeout: 1000 })
    await simplePeer.discover()
    await expect(promise).toResolve()
    expect(simplePeer.signalClient.connect).toHaveBeenCalledWith(otherPeerID, { userIdentifier, features: ['track-reuse'] }, defaultOpts.peerOpts)
    // TODO: Check for setupPeer call
  })

  test('Reconnects to an already connected peer', async () => {
    const simplePeer = create()
    await simplePeer.setup()
    simplePeer.setupPeer = vi.fn()
    mockSimpleSignalClient(simplePeer)
    const peers = [nanoid(), nanoid()]
    // Pretend to have connected to peers[1]
    simplePeer.discoveryIDToPeer[peers[1]] = {}
    await simplePeer.signalClient.emit('discover', peers)
    await clock.advanceTimersByTimeAsync(10)
    await expect(simplePeer.signalClient.connect).toHaveBeenCalledTimes(2)
    await expect(simplePeer.signalClient.connect).toHaveBeenCalledWith(peers[0], { userIdentifier: simplePeer.userIdentifier, features: ['track-reuse'] }, simplePeer.options.peerOpts)
    await expect(simplePeer.setupPeer).toHaveBeenCalledTimes(2)
  })

  test('Calls setupPeer for every request', async () => {
    const simplePeer = create()
    await simplePeer.setup()
    simplePeer.setupPeer = vi.fn().mockImplementation((peer: FakePeer, metadata: FakeMetadata, discoveryID: string) => {
      simplePeer.discoveryIDToPeer[discoveryID] = peer
    })

    const request1 = mockRequest()
    const request2 = mockRequest()
    const requests = [request1, request2, request1]
    for (const req of requests) {
      await simplePeer.signalClient.emit('request', req)
    }
    await simplePeer.lock.acquire('discoveryIDToPeer', async () => {
      expect(request1.accept).toHaveBeenCalledTimes(2)
      expect(request2.accept).toHaveBeenCalledTimes(1)
      expect(request1.reject).toHaveBeenCalledTimes(0)
      expect(simplePeer.setupPeer).toHaveBeenCalledTimes(3)
    })
  })

  describe('setupPeer', () => {
    let peer: FakePeer
    let simplePeer: SimplePeer
    beforeEach(async () => {
      simplePeer = create({ requestTimeoutMS: 50 })
      await simplePeer.setup()
      peer = new FakePeer()
    })

    describe('signals', () => {
      beforeEach(async () => {
        await simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)
      })
      test('Emits error on non-JSON input', async () => {
        const promise = testForEvent(simplePeer, 'error')
        peer.emit('data', 'test')
        await expect(promise).resolves.toEqual(new BadDataError('', peer.peerID, 'test'))
      })
      describe('no-stream', () => {
        test('Clears out all of the peer\'s remote streams', async () => {
          const type = 'webcam'
          const streams = [...Array(3)].map(x => {
            const stream = new FakeMediaStream()
            simplePeer.remoteStreamInfo[stream.id] = { peer, type, stream, videoPaused: false, audioPaused: false }
            return stream
          })
          const lastStream = streams[streams.length - 1]
          // Tweak the last stream to be of a different type
          simplePeer.remoteStreamInfo[lastStream.id].type = 'screen'

          peer._remoteStreams = streams
          await peer.emit('data', JSON.stringify({
            action: 'no-stream',
            type
          }))
          expect(peer._remoteStreams).toHaveLength(0)
          const keys = Object.keys(simplePeer.remoteStreamInfo)
          expect(keys).toHaveLength(1)
          expect(keys).toEqual(expect.arrayContaining([lastStream.id]))
        })

        test('Emits \'no-stream\' event upwards', async () => {
          const promise = testForEvent(simplePeer, 'no-stream', { timeout: 250 })
          await peer.emit('data', JSON.stringify({
            action: 'no-stream'
          }))
          await expect(promise).toResolve()
        })
      })

      describe('destroy', () => {
        test('Removes entry from \'peers\'', async () => {
          const promise = testForEvent(simplePeer, 'destroy')
          await peer.emit('destroy')
          await expect(promise).toResolve()
          expect(simplePeer.peers[peer.peerID]).toBeUndefined()
        })
      })

      describe('get-stream-info', () => {
        let streamID: string
        let nonce: string
        let type: string
        let expectedResult: any
        beforeEach(async () => {
          nonce = nanoid()
          type = 'dummy'
          const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
          stream.getVideoTracks()[0].enabled = false
          simplePeer.streamInfo[stream.id] = { type, stream, videoPaused: true, audioPaused: false }
          streamID = stream.id

          expectedResult = {
            action: 'stream-info',
            nonce,
            type,
            videoPaused: true,
            audioPaused: false
          }
        })
        test('Returns stream info for valid streamID', async () => {
          peer.send = vi.fn()
          await peer.emit('data', JSON.stringify({
            action: 'get-stream-info',
            nonce,
            streamID
          }))
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify(expectedResult))
        })

        test('Returns proper nonce', async () => {
          peer.send = vi.fn()
          await peer.emit('data', JSON.stringify({
            action: 'get-stream-info',
            nonce,
            streamID
          }))
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify(expectedResult))

          // Now, try a different nonce to make sure it works
          peer.send.mockClear()
          nonce = nanoid()
          await peer.emit('data', JSON.stringify({
            action: 'get-stream-info',
            nonce,
            streamID
          }))
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            ...expectedResult,
            nonce
          }))
        })

        test('Returns null for invalid streamID', async () => {
          peer.send = vi.fn()
          await peer.emit('data', JSON.stringify({
            action: 'get-stream-info',
            nonce,
            streamID: 'does-not-exist'
          }))
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            ...expectedResult,
            type: null,
            videoPaused: undefined,
            audioPaused: undefined
          }))
        })
      })
      describe('stream', () => {
        test('Does not emit \'stream\' event if stream-info request times out', async () => {
          peer.send = vi.fn()
          peer.emit('stream', new FakeMediaStream())
          const promise = testForEvent(simplePeer, 'error')
          await clock.advanceTimersByTimeAsync(1000)
          await expect(promise).resolves.toEqual(new RequestTimedOutError('get-stream-info', peer.peerID))
        })
        test('Emits \'stream\' event once stream information is received', async () => {
          peer.send = vi.fn().mockImplementation(async (str: string) => {
            const data = JSON.parse(str)
            const { nonce } = data
            // First, send some garbage data
            const promise = testForEvent(simplePeer, 'error')
            peer.emit('data', 'garbage-data')
            await expect(promise).resolves.toEqual(new BadDataError('', peer.peerID, 'garbage-data'))

            // Now, send data, but with bad nonce
            peer.emit('data', JSON.stringify({
              action: 'stream-info',
              nonce: nanoid(),
              type: 'bad-type'
            }))

            // Now, send real data
            peer.emit('data', JSON.stringify({
              action: 'stream-info',
              nonce,
              type: 'screen'
            }))
          })
          const streamPromise = testForEvent(simplePeer, 'stream')
          const dataPromise = testForEvent(peer, 'data')
          const stream = new FakeMediaStream()
          peer.emit('stream', stream)
          await expect(dataPromise).toResolve()
          expect(peer.send).toHaveBeenCalledTimes(1)

          await expect(streamPromise).resolves.toMatchObject({
            peer,
            stream
          })
        })
      })
    })

    test('Sends all local streams to peers', async () => {
      simplePeer.streams = [...Array(5)].map(x => new FakeMediaStream())
      simplePeer.streams.forEach(({ id }, idx) => {
        simplePeer.streamInfo[id] = { type: idx % 2 ? 'audio' : 'video' }
      })
      peer.addStream = vi.fn()
      peer.send = vi.fn()
      await simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)
      expect(peer.addStream).toHaveBeenCalledTimes(simplePeer.streams.length)
    })
  })

  describe('destroy', () => {
    let simplePeer: SimplePeer
    beforeEach(async () => {
      simplePeer = create()
      await simplePeer.setup()
      simplePeer.streams = [...Array(5)].map(x => new FakeMediaStream(null, { numVideoTracks: 2, numAudioTracks: 2 }))
      simplePeer.streams.forEach(({ id }, idx) => {
        simplePeer.streamInfo[id] = { type: idx % 2 ? 'screen' : 'webcam' }
      })
    })

    test('Clears out data even if signalClient is not initialized', async () => {
      simplePeer.signalClient = undefined as any
      await simplePeer.destroy()
      expect(simplePeer.streams).toHaveLength(0)
      expect(simplePeer.streamInfo).toEqual({})
    })

    test('Clears out all streams', async () => {
      await simplePeer.destroy()
      expect(simplePeer.streams).toHaveLength(0)
    })

    test('Clears out all streamInfo', async () => {
      await simplePeer.destroy()
      expect(simplePeer.streamInfo).toEqual({})
    })

    test('Disconnects from all peers', async () => {
      const peers: { [key: string]: FakePeer } = {}
      const peersArray = [...Array(3)].map(x => new FakePeer())
      peersArray.forEach(peer => {
        peer.destroy = vi.fn()
        peers[peer.peerID] = peer
      })

      simplePeer.signalClient.peers = vi.fn().mockReturnValue(peersArray)
      await simplePeer.destroy()
      for (const peer of peersArray) {
        expect(peer.destroy).toHaveBeenCalledTimes(1)
      }
    })
  })

  describe('sendStream', () => {
    let simplePeer: SimplePeer
    beforeEach(async () => {
      simplePeer = create()
      await simplePeer.setup()
    })

    test('New stream is still saved if signalClient is uninitialized', async () => {
      simplePeer.signalClient = undefined as any
      const newStream = new FakeMediaStream()
      simplePeer.sendStream(newStream, new FakeMediaStream(), 'screen')
      expect(simplePeer.streams).toEqual(expect.arrayContaining([newStream]))
    })

    test('Everything works fine if newStream is null/undefined', async () => {
      simplePeer.signalClient = undefined as any
      const oldStream = new FakeMediaStream()
      simplePeer.streams.push(oldStream)
      simplePeer.sendStream(null, oldStream, 'screen')
      expect(simplePeer.streams).toHaveLength(0)
    })

    test('Everything works fine if oldStream is null/undefined', async () => {
      simplePeer.signalClient = undefined as any
      const newStream = new FakeMediaStream()
      simplePeer.sendStream(newStream, null, 'screen')
      expect(simplePeer.streams).toEqual(expect.arrayContaining([newStream]))
    })

    test('oldStream (if specified) is removed from streams', async () => {
      simplePeer.signalClient = undefined as any
      const oldStream = new FakeMediaStream()
      simplePeer.streams.push(oldStream)
      const newStream = new FakeMediaStream()
      simplePeer.sendStream(newStream, oldStream, 'screen')
      expect(simplePeer.streams).toEqual(expect.arrayContaining([newStream]))
    })

    test('Non-existent oldStream is ignored without errors', async () => {
      simplePeer.signalClient = undefined as any
      const oldStream = new FakeMediaStream()
      const newStream = new FakeMediaStream()
      simplePeer.sendStream(newStream, oldStream, 'screen')
      expect(simplePeer.streams).toEqual(expect.arrayContaining([newStream]))
    })

    describe('With connected peers', () => {
      let peers: { [key: string]: FakePeer }
      let newStream: FakeMediaStream
      let oldStream: FakeMediaStream

      function addPeers (count: number) {
        const ret: FakePeer[] = []
        ;[...Array(count)].forEach(x => {
          const peer = new FakePeer()
          peer.peerID = nanoid()
          ret.push(peer)
          peers[peer.peerID] = peer
          // Mocks
          peer.addStream = vi.fn()
          peer.send = vi.fn()
          peer.removeStream = vi.fn()
        })
        return ret
      }

      beforeEach(() => {
        peers = {}
        newStream = new FakeMediaStream()
        oldStream = new FakeMediaStream()
        simplePeer.peers = peers
      })
      test('Sends newStream to all peers', async () => {
        const connectedPeers = addPeers(3)
        newStream = new FakeMediaStream(null, { numVideoTracks: 2, numAudioTracks: 2 })
        await simplePeer.sendStream(newStream, oldStream, 'screen')
        for (const peer of connectedPeers) {
          expect(peer.addStream).toHaveBeenCalledTimes(1)
        }
      })
      test('Removes oldStream from all peers', async () => {
        // Send a stream to all peers
        const connectedPeers = addPeers(3)
        await simplePeer.sendStream(newStream, null, 'screen')
        for (const peer of connectedPeers) {
          expect(peer.addStream).toHaveBeenCalledTimes(1)
        }
        // Now, remove it and ensure that removeStream was called
        const mappedStreams = connectedPeers.map(peer => peer.streamMap.get(newStream))
        await simplePeer.sendStream(new FakeMediaStream(), newStream, 'screen')
        for (let idx = 0; idx < connectedPeers.length; idx++) {
          const peer = connectedPeers[idx]
          const mappedStream = mappedStreams[idx]
          expect(peer.removeStream).toHaveBeenCalledTimes(1)
          expect(peer.removeStream).toHaveBeenCalledWith(mappedStream)
        }
      })
      test('Sends \'no-stream\' signal if there are no tracks/streams available', async () => {
        const connectedPeers = addPeers(3)
        const type = 'screen'
        await simplePeer.sendStream(newStream, oldStream, type)
        for (const peer of connectedPeers) {
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            action: 'no-stream',
            type
          }))
          peer.send.mockClear()
        }
        // Now, check when newStream is null
        await simplePeer.sendStream(null, newStream, 'screen')
        for (const peer of connectedPeers) {
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            action: 'no-stream',
            type
          }))
          peer.send.mockClear()
        }
      })

      test('Removes oldStream from streams and streamInfo', async () => {
        const connectedPeers = addPeers(3)
        oldStream = new FakeMediaStream()
        await simplePeer.sendStream(oldStream, null, 'screen')
        expect(simplePeer.streams).toHaveLength(1)
        expect(Object.values(simplePeer.streamInfo)).toHaveLength(4) // one for  each peer, and one for the new stream itself

        // Now, remove this stream
        await simplePeer.sendStream(null, oldStream, 'screen')
        expect(simplePeer.streams).toHaveLength(0)
        expect(simplePeer.streamInfo).toEqual({})
      })

      test('sendScreen', async () => {
        simplePeer.sendStream = vi.fn()
        simplePeer.sendScreen(newStream, oldStream)
        expect(simplePeer.sendStream).toHaveBeenCalledWith(newStream, oldStream, 'screen')
      })

      test('sendWebcam', async () => {
        simplePeer.sendStream = vi.fn()
        simplePeer.sendWebcam(newStream, oldStream)
        expect(simplePeer.sendStream).toHaveBeenCalledWith(newStream, oldStream, 'webcam')
      })

      test('stopScreen', () => {
        expect(() => simplePeer.stopScreen()).not.toThrow()
      })
    })
  })

  describe('updateVolume', () => {
    let simplePeer: SimplePeer
    let peer: FakePeer
    beforeEach(async () => {
      peer = new FakePeer()
      simplePeer = create({ requestTimeoutMS: 50 })
      await simplePeer.setup()
      await simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)
    })
    test('Throw error if no peer found', async () => {
      await expect(simplePeer.updateVolume(0.3, 'bad')).rejects.toThrow()
    })
    test('Throw error if no stream type specified', async () => {
      await expect(simplePeer.updateVolume(0.3, peer.peerID)).rejects.toThrow()
    })
    test('Updates volume of stream', async () => {
      const volume = 0.3
      const type = 'screen'
      // Create a fake stream
      const stream = new FakeMediaStream(null, { numAudioTracks: 1 })
      // Mock the stream.volume function
      stream.volume = vi.fn()
      // Set up the remoteStreamInfo so the updateVolume method finds this stream
      simplePeer.remoteStreamInfo[stream.id] = { peer, type, stream } as any

      await simplePeer.updateVolume(volume, peer.peerID, type)
      expect(stream.volume).toHaveBeenCalledWith(volume)
    })
  })

  describe('_getRemoteStreamInfo', () => {
    test('Removes existing info if any', async () => {
      const simplePeer = create()
      const peer = new FakePeer()
      const type = 'screen'
      const fakeStreams = [new FakeMediaStream(), new FakeMediaStream()]
      fakeStreams.forEach(stream => {
        simplePeer.remoteStreamInfo[stream.id] = { peer, stream, type } as any
      })
      const newStream = new FakeMediaStream()
      peer.send = vi.fn().mockImplementation((data: string) => {
        const json = JSON.parse(data)
        peer.emit('data', JSON.stringify({
          action: 'stream-info',
          nonce: json.nonce,
          streamID: json.streamID,
          type
        }))
      })
      await simplePeer._getRemoteStreamInfo(peer, newStream)
      fakeStreams.forEach(stream => {
        expect(simplePeer.remoteStreamInfo[stream.id]).toBeUndefined()
      })
      expect(simplePeer.remoteStreamInfo[newStream.id]).toBeTruthy()
    })
  })

  describe.each([
    ['webcam', 'video', 'videoPaused', 'consumerVideoPaused'],
    ['webcam', 'audio', 'audioPaused', 'consumerAudioPaused']
  ])('Pause/Resume (%s-%s)', (type, kind, field, consumerField) => {
    let simplePeer: SimplePeer
    let peers: FakePeer[]
    let stream: FakeMediaStream
    beforeEach(async () => {
      peers = [...Array(5)].map(x => {
        const peer = new FakePeer()
        peer.send = vi.fn()
        return peer
      })
      simplePeer = create({ requestTimeoutMS: 50 })
      await simplePeer.setup()
      simplePeer.signalClient.peers = vi.fn().mockReturnValue(peers)
      await Promise.all(peers.map(peer => simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)))
    })

    describe('Producer', () => {
      beforeEach(async () => {
        stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
        await simplePeer.sendWebcam(stream)
      })

      describe('pauseProducer', () => {
        test('Pausing producer sends \'pauseProducer\' event to all peers', async () => {
          peers.forEach(peer => {
            peer.send = vi.fn()
          })
          await simplePeer.pauseProducer(type, kind)
          for (const peer of peers) {
            expect(peer.send).toHaveBeenCalledTimes(1)
            expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
              action: 'pauseProducer',
              kind,
              type
            }))
          }
        })

        test('Pausing non-existent producer throws error', async () => {
          expect(() => simplePeer.pauseProducer('dummy', kind)).toThrow()
        })

        test(`Pausing producer stores '${field}=true' in streamInfo`, async () => {
          await simplePeer.pauseProducer(type, kind)
          const infos = simplePeer._getStreamInfo(type)
          for (const info of infos) {
            expect(info[field]).toBeTrue()
          }
        })

        test('Peers emit \'stream-update\' event when they receive \'pauseProducer\'', async () => {
          for (const peer of peers) {
            let promise = new Promise<void>(resolve => {
              peer.send = vi.fn().mockImplementation((data: string) => {
                const json = JSON.parse(data)
                const { nonce } = json
                peer.emit('data', JSON.stringify({
                  action: 'stream-info',
                  nonce,
                  type,
                  kind,
                  videoPaused: false,
                  audioPaused: false
                }))
                resolve()
              })
            })
            const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
            peer.emit('stream', stream)
            await expect(promise).toResolve()
            promise = testForEvent(simplePeer, 'stream-update', { timeout: 100 }) as Promise<void>
            peer.emit('data', JSON.stringify({
              action: 'pauseProducer',
              kind,
              type
            }))
            await expect(promise).toResolve()
            const data = await promise as any
            expect(data.data.type).toEqual(type)
            expect(data.data[field]).toBe(true)
            expect(simplePeer.remoteStreamInfo[stream.id][field]).toBe(true)
          }
        })
      })

      describe('resumeProducer', () => {
        test('Resuming producer sends \'resumeProducer\' event to all peers', async () => {
          peers.forEach(peer => {
            peer.send = vi.fn()
          })
          await simplePeer.resumeProducer(type, kind)
          for (const peer of peers) {
            expect(peer.send).toHaveBeenCalledTimes(1)
            expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
              action: 'resumeProducer',
              kind,
              type
            }))
          }
        })

        test('Resuming non-existent producer throws error', async () => {
          expect(() => simplePeer.resumeProducer('dummy', kind)).toThrow()
        })

        test(`Resuming producer stores '${field}=false' in streamInfo`, async () => {
          await simplePeer.resumeProducer(type, kind)
          const infos = simplePeer._getStreamInfo(type)
          for (const info of infos) {
            expect(info[field]).toBeFalse()
          }
        })

        test('Peers emit \'stream-update\' event when they receive \'resumeProducer\'', async () => {
          for (const peer of peers) {
            let promise = new Promise<void>(resolve => {
              peer.send = vi.fn().mockImplementation((data: string) => {
                const json = JSON.parse(data)
                const { nonce } = json
                peer.emit('data', JSON.stringify({
                  action: 'stream-info',
                  nonce,
                  type,
                  kind,
                  videoPaused: true,
                  audioPaused: true
                }))
                resolve()
              })
            })
            const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
            peer.emit('stream', stream)
            await expect(promise).toResolve()
            promise = testForEvent(simplePeer, 'stream-update', { timeout: 100 }) as Promise<void>
            peer.emit('data', JSON.stringify({
              action: 'resumeProducer',
              kind,
              type
            }))
            await expect(promise).toResolve()
            const data = await promise as any
            expect(data.data.type).toEqual(type)
            expect(data.data[field]).toBe(false)
            expect(simplePeer.remoteStreamInfo[stream.id][field]).toBe(false)
          }
        })
      })
    })

    describe('Consumer', () => {
      let peer: FakePeer
      beforeEach(async () => {
        peer = peers[1]
        peer._remoteStreams = [...Array(2)].map(x => {
          const stream = new FakeMediaStream({ numVideoTracks: 1, numAudioTracks: 1 })
          simplePeer.remoteStreamInfo[stream.id] = { peer, stream, type, videoPaused: false, audioPaused: false } as any
          return stream
        })
      })
      describe('pauseConsumer', () => {
        test('Pausing consumer sends \'pauseConsumer\' event to relevant peer', async () => {
          peers.forEach(peer => {
            peer.send = vi.fn()
          })
          await simplePeer.pauseConsumer(type, kind, peer.peerID)
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            action: 'pauseConsumer',
            kind,
            type
          }))
        })

        test('Pausing non-existent consumer throws error', async () => {
          await expect(simplePeer.pauseConsumer('dummy', kind)).rejects.toThrow()
        })

        test(`Pausing consumer stores '${field}=true' in streamInfo`, async () => {
          await simplePeer.pauseConsumer(type, kind, peer.peerID)
          const infos = simplePeer._getStreamInfo(type)
          for (const info of infos) {
            expect(info[field]).toBeTrue()
          }
        })

        test('Peers emit \'consumer-update\' event when they receive \'pauseConsumer\'', async () => {
          let promise = new Promise<void>(resolve => {
            peer.send = vi.fn().mockImplementation((data: string) => {
              const json = JSON.parse(data)
              const { nonce } = json
              peer.emit('data', JSON.stringify({
                action: 'stream-info',
                nonce,
                type,
                kind,
                videoPaused: false,
                audioPaused: false
              }))
              resolve()
            })
          })
          const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
          await simplePeer.sendWebcam(stream)
          promise = testForEvent(simplePeer, 'consumer-update', { timeout: 100 }) as Promise<void>
          peer.emit('data', JSON.stringify({
            action: 'pauseConsumer',
            kind,
            type
          }))
          await expect(promise).toResolve()
          const data = await promise as any
          expect(data.data.type).toEqual(type)
          expect(data.data[consumerField]).toBeTrue()
          const info = simplePeer._getStreamInfo({ type, peer })[0]
          expect(info[consumerField]).toBeTrue()
        })

        test('A viewer pausing what we send does not look like a paused remote stream', async () => {
          peer.send = vi.fn().mockImplementation((data: string) => {
            const { nonce } = JSON.parse(data)
            peer.emit('data', JSON.stringify({ action: 'stream-info', nonce, type, kind, videoPaused: false, audioPaused: false }))
          })
          const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
          await simplePeer.sendWebcam(stream)
          const onStreamUpdate = vi.fn()
          simplePeer.on('stream-update', onStreamUpdate)
          const handled = testForEvent(simplePeer, 'consumer-update', { timeout: 100 })
          peer.emit('data', JSON.stringify({ action: 'pauseConsumer', kind, type }))
          await handled
          expect(onStreamUpdate).not.toHaveBeenCalled()
        })
      })

      describe('resumeConsumer', () => {
        test('Resuming consumer sends \'resumeConsumer\' event to relevant peer', async () => {
          peers.forEach(peer => {
            peer.send = vi.fn()
          })
          await simplePeer.resumeConsumer(type, kind, peer.peerID)
          expect(peer.send).toHaveBeenCalledTimes(1)
          expect(peer.send).toHaveBeenCalledWith(JSON.stringify({
            action: 'resumeConsumer',
            kind,
            type
          }))
        })

        test('Resuming non-existent consumer throws error', async () => {
          await expect(simplePeer.resumeConsumer('dummy', kind)).rejects.toThrow()
        })

        test(`Resuming consumer stores '${field}=false' in streamInfo`, async () => {
          await simplePeer.resumeConsumer(type, kind, peer.peerID)
          const infos = simplePeer._getStreamInfo(type)
          for (const info of infos) {
            expect(info[field]).toBeFalse()
          }
        })

        test('Peers emit \'consumer-update\' event when they receive \'resumeConsumer\'', async () => {
          let promise = new Promise<void>(resolve => {
            peer.send = vi.fn().mockImplementation((data: string) => {
              const json = JSON.parse(data)
              const { nonce } = json
              peer.emit('data', JSON.stringify({
                action: 'stream-info',
                nonce,
                type,
                kind,
                videoPaused: false,
                audioPaused: false
              }))
              resolve()
            })
          })
          const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 })
          await simplePeer.sendWebcam(stream)
          promise = testForEvent(simplePeer, 'consumer-update', { timeout: 100 }) as Promise<void>
          peer.emit('data', JSON.stringify({
            action: 'resumeConsumer',
            kind,
            type
          }))
          await expect(promise).toResolve()
          const data = await promise as any
          expect(data.data.type).toEqual(type)
          expect(data.data[consumerField]).toBeFalse()
          const info = simplePeer._getStreamInfo({ type, peer })[0]
          expect(info[consumerField]).toBeFalse()
        })
      })
    })
  })

  test('\'volume\' event updates remoteStreamInfo volume', async () => {
    const simplePeer = create()
    const streamID = nanoid()
    const volume = 0.4
    simplePeer.remoteStreamInfo[streamID] = {} as any
    const peer = new FakePeer()
    await simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)
    await peer.emit('data', JSON.stringify({
      action: 'volume',
      data: { streamID, volume }
    }))
    expect(simplePeer.remoteStreamInfo[streamID].volume).toEqual(volume)
  })
})

describe('wrapSocketForSignalClient', () => {
  let socket: any
  let wrapped: ReturnType<typeof wrapSocketForSignalClient>
  beforeEach(() => {
    const emitter = new Emittery()
    socket = {
      on: vi.fn().mockImplementation((...args: any[]) => emitter.on(...args)),
      emit: vi.fn().mockImplementation((...args: any[]) => emitter.emit(...args)),
      off: vi.fn().mockImplementation((...args: any[]) => emitter.off(...args)),
      close: vi.fn()
    }
    wrapped = wrapSocketForSignalClient(socket)
  })

  describe('on', () => {
    test('Sets up event listeners on underlying socket', async () => {
      const cb = vi.fn()
      const event = 'test'
      wrapped.on(event, cb)
      expect(socket.on).toHaveBeenCalledWith(event, cb)
    })

    test('Able to set up multiple listeners for same event', async () => {
      const data = 'foo'
      const event1 = 'test1'
      const cb1 = vi.fn()
      const cb2 = vi.fn()
      wrapped.on(event1, cb1)
      wrapped.on(event1, cb2)
      await socket.emit(event1, data)
      expect(cb1).toHaveBeenCalledWith(data)
      expect(cb2).toHaveBeenCalledWith(data)
    })

    test('Can set up multiple, independent event listeners', async () => {
      const data = 'foo'
      const event1 = 'test1'
      const cb1 = vi.fn()
      const event2 = 'test2'
      const cb2 = vi.fn()
      wrapped.on(event1, cb1)
      wrapped.on(event2, cb2)

      await socket.emit(event1, data)
      expect(cb1).toHaveBeenCalledWith(data)
      expect(cb2).not.toHaveBeenCalled()

      cb1.mockClear()
      cb2.mockClear()

      await socket.emit(event2, data)
      expect(cb2).toHaveBeenCalledWith(data)
      expect(cb1).not.toHaveBeenCalled()
    })
  })

  describe('emit', () => {
    test('Emits event on underlying socket', async () => {
      const data = 'foo'
      const event = 'test'
      wrapped.emit(event, data)
      expect(socket.emit).toHaveBeenCalledWith(event, data)
    })
  })

  describe('off', () => {
    test('Removes event listener from underlying socket', async () => {
      const data = 'foo'
      const event1 = 'test1'
      const cb1 = vi.fn()
      const cb2 = vi.fn()
      socket.on(event1, cb1)
      socket.on(event1, cb2)
      wrapped.off(event1, cb1)
      await socket.emit(event1, data)
      expect(cb2).toHaveBeenCalledWith(data)
      expect(cb1).not.toHaveBeenCalled()
    })
    test('Calls socket.off for unregistered event', async () => {
      const event1 = 'test1'
      const cb1 = vi.fn()
      socket.on(event1, cb1)
      wrapped.off('bad', cb1)
      expect(socket.off).toHaveBeenCalled()
    })
    test('Removes entry from map', async () => {
      const event1 = 'test1'
      const cb1 = vi.fn()
      const cb2 = vi.fn()
      wrapped.listeners.set(event1, new Set([cb1, cb2]))
      wrapped.off(event1, cb1)
      expect(wrapped.listeners.get(event1)?.size).toBe(1)
    })
    test('Deletes map entry if all callbacks are removed for an event', async () => {
      const event1 = 'test1'
      const cb1 = vi.fn()
      const cb2 = vi.fn()
      wrapped.listeners.set(event1, new Set([cb1, cb2]))
      wrapped.off(event1, cb1)
      wrapped.off(event1, cb2)
      expect(wrapped.listeners.has(event1)).toBe(false)
    })
  })
  describe('close', () => {
    let event1: string
    let cb1: ReturnType<typeof vi.fn>
    let event2: string
    let cb2: ReturnType<typeof vi.fn>
    beforeEach(() => {
      event1 = 'test1'
      cb1 = vi.fn()
      event2 = 'test2'
      cb2 = vi.fn()
      wrapped.listeners.set(event1, new Set([cb1]))
      wrapped.listeners.set(event2, new Set([cb2]))
    })
    test('Removes all event listeners from underlying socket', async () => {
      wrapped.close()
      expect(socket.off).toHaveBeenNthCalledWith(1, event1, cb1)
      expect(socket.off).toHaveBeenNthCalledWith(2, event2, cb2)
    })
    test('Does not close the socket', async () => {
      wrapped.close()
      expect(socket.close).not.toHaveBeenCalled()
    })
  })
})

describe('Teardown and failure handling', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function fakePeer () {
    const peer = new FakePeer() as any
    peer.send = vi.fn()
    peer.destroy = vi.fn()
    return peer
  }

  async function setUp () {
    const simplePeer = create({ requestTimeoutMS: 50 })
    await simplePeer.setup()
    return simplePeer
  }

  test.each([
    ['discovered', async (simplePeer: SimplePeer, failure: any) => {
      simplePeer.signalClient.connect = vi.fn().mockRejectedValue(failure)
      simplePeer.signalClient.emit('discover', ['remote'])
    }],
    ['requesting', async (simplePeer: SimplePeer, failure: any) => {
      simplePeer.signalClient.emit('request', { metadata: { userIdentifier: 'remote' }, accept: vi.fn().mockRejectedValue(failure) } as any)
    }]
  ])('Reports a %s peer that could not be connected to', async (_name, trigger) => {
    const simplePeer = await setUp()
    const error = simplePeer.once('error')
    await trigger(simplePeer, { metadata: { code: 'ERR_CONNECTION_TIMEOUT' } })
    await expect(error).resolves.toMatchObject({ code: 'ERR_CONNECTION_TIMEOUT', peerID: 'remote' })
  })

  test('Says nothing about connections that destroy() itself cut short', async () => {
    const simplePeer = await setUp()
    let reject!: (reason: any) => void
    simplePeer.signalClient.connect = vi.fn().mockReturnValue(new Promise((_resolve, _reject) => { reject = _reject }))
    simplePeer.signalClient.emit('discover', ['remote'])
    const onError = vi.fn()
    simplePeer.on('error', onError)
    await simplePeer.destroy()
    reject({ metadata: { code: 'ERR_PREMATURE_CLOSE' } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(onError).not.toHaveBeenCalled()
  })

  test('destroy() stops the volume meter of a stream still being sent', async () => {
    const stop = vi.spyOn(VolumeMeter.prototype, 'stop')
    const clear = vi.spyOn(global, 'clearInterval')
    const simplePeer = await setUp()
    await simplePeer.sendWebcam(new FakeMediaStream(null, { numAudioTracks: 1 }) as any, null)
    const { interval } = Object.values(simplePeer.streamInfo)[0]
    await simplePeer.destroy()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(clear).toHaveBeenCalledWith(interval)
  })

  test('A peer joining while the volume meter is starting gets the stream', async () => {
    let started!: () => void
    vi.spyOn(VolumeMeter.prototype, 'start').mockReturnValue(new Promise<void>(resolve => { started = resolve }))
    const simplePeer = await setUp()
    const sending = simplePeer.sendWebcam(new FakeMediaStream(null, { numAudioTracks: 1 }) as any, null)
    const peer = fakePeer()
    await simplePeer.setupPeer(peer, generateFakeMetadata(), peer.peerID)
    expect(peer.addStream).toHaveBeenCalledTimes(1)
    started()
    await sending
    await simplePeer.destroy()
  })

  test('Does not meter a stream removed while its meter was starting', async () => {
    let started!: () => void
    vi.spyOn(VolumeMeter.prototype, 'start').mockReturnValue(new Promise<void>(resolve => { started = resolve }))
    const simplePeer = await setUp()
    const stream = new FakeMediaStream(null, { numAudioTracks: 1 }) as any
    const sending = simplePeer.sendWebcam(stream, null)
    await vi.waitFor(() => expect(started).toBeDefined())
    const interval = vi.spyOn(global, 'setInterval')
    await simplePeer.sendWebcam(null, stream)
    started()
    await sending
    expect(interval).not.toHaveBeenCalled()
  })

  test('One peer failing does not stop the others getting the stream', async () => {
    const simplePeer = await setUp()
    const [broken, healthy] = [fakePeer(), fakePeer()]
    broken.addStream = vi.fn().mockImplementation(() => { throw new Error('destroyed') })
    simplePeer.peers = { [broken.peerID]: broken, [healthy.peerID]: healthy }
    const stream = new FakeMediaStream(null, { numVideoTracks: 1 }) as any
    await simplePeer.sendWebcam(stream, null)
    expect(healthy.addStream).toHaveBeenCalledTimes(1)
    expect(simplePeer.streams).toEqual([stream])
  })

  test('Hooks a source track once, and stops the clones it no longer sends', async () => {
    const simplePeer = await setUp()
    const stream = new FakeMediaStream(null, { numVideoTracks: 1 }) as any
    const [track] = stream.getTracks()
    const listen = vi.spyOn(track, 'addEventListener')
    const peers = [fakePeer(), fakePeer()]
    simplePeer.peers = Object.fromEntries(peers.map(p => [p.peerID, p]))
    await simplePeer.sendWebcam(stream, null)
    expect(listen).toHaveBeenCalledTimes(1)
    const clones = peers.map(p => p.streamMap.get(stream).getTracks()[0])
    await simplePeer.sendWebcam(null, stream)
    clones.forEach(clone => expect(clone.stop).toHaveBeenCalled())
  })

  test('Forgets a closed peer without forgetting its replacement', async () => {
    const simplePeer = await setUp()
    const [first, second] = [fakePeer(), fakePeer()]
    await simplePeer.setupPeer(first, generateFakeMetadata('remote'), 'remote')
    await simplePeer.setupPeer(second, generateFakeMetadata('remote'), 'remote')
    simplePeer.remoteStreamInfo.old = { peer: first, type: 'webcam', stream: { id: 'old' } } as any
    simplePeer.remoteStreamInfo.new = { peer: second, type: 'webcam', stream: { id: 'new' } } as any
    await first.emit('close')
    expect(simplePeer.peers.remote).toBe(second)
    expect(simplePeer.discoveryIDToPeer.remote).toBe(second)
    expect(Object.keys(simplePeer.remoteStreamInfo)).toEqual(['new'])
  })

  test('updateSocket keeps what existing peers need, and destroy() releases both clients', async () => {
    const simplePeer = await setUp()
    const peer = fakePeer()
    simplePeer.peers = { [peer.peerID]: peer }
    await simplePeer.sendWebcam(new FakeMediaStream(null, { numVideoTracks: 1 }) as any, null)
    const infos = Object.keys(simplePeer.streamInfo)
    const old = simplePeer.signalClient
    const destroyOld = vi.spyOn(old, 'destroy')
    await simplePeer.updateSocket(new Emittery() as any)
    expect(Object.keys(simplePeer.streamInfo)).toEqual(infos)
    await simplePeer.destroy()
    expect(destroyOld).toHaveBeenCalledTimes(1)
  })

  test('destroy() part way through a send leaves nothing behind', async () => {
    const simplePeer = await setUp()
    const peer = fakePeer()
    simplePeer.peers = { [peer.peerID]: peer }
    const stream = new FakeMediaStream(null, { numVideoTracks: 1, numAudioTracks: 1 }) as any
    const interval = vi.spyOn(global, 'setInterval')
    peer.addStream = vi.fn().mockImplementation(() => { simplePeer.destroy() })
    await simplePeer.sendWebcam(stream, null)
    expect(simplePeer.streams).toEqual([])
    expect(simplePeer.streamInfo).toEqual({})
    expect(interval).not.toHaveBeenCalled()
  })

  test('Leaves no listener behind when a stream info request fails', async () => {
    const simplePeer = await setUp()
    const peer = fakePeer()
    const off = vi.spyOn(peer, 'off')
    peer.send = vi.fn().mockImplementation(() => { throw new Error('channel closed') })
    await expect(simplePeer._getRemoteStreamInfo(peer, new FakeMediaStream() as any)).rejects.toThrow('channel closed')
    expect(off).toHaveBeenCalledWith('data', expect.any(Function))
  })
})

describe('Reusing senders', () => {
  class Track {
    id = nanoid()
    enabled = true
    constructor (public kind: 'audio' | 'video') {}
    stop = vi.fn()
    addEventListener = vi.fn()
    clone () {
      const clone = new Track(this.kind)
      clone.enabled = this.enabled
      return clone
    }
  }

  function media (...kinds: Array<'audio' | 'video' | Track>) {
    return new FakeMediaStream(kinds.map(x => typeof x === 'string' ? new Track(x) : x)) as any
  }

  const reuse = { features: ['track-reuse'] }

  async function setUp (metadata: any = reuse) {
    const simplePeer = create({ requestTimeoutMS: 50 })
    await simplePeer.setup()
    const peer = new FakePeer() as any
    const sent: any[] = []
    peer.send = vi.fn((data: string) => sent.push(JSON.parse(data)))
    peer.addTrack = vi.fn()
    peer.replaceTrack = vi.fn()
    peer.destroy = vi.fn()
    await simplePeer.setupPeer(peer, { userIdentifier: 'remote', ...metadata } as any, 'remote')
    return { simplePeer, peer, sent }
  }

  const actions = (sent: any[]) => sent.map(x => x.action)

  test('Restarting the camera replaces the track on the sender the peer already has', async () => {
    const { simplePeer, peer, sent } = await setUp()
    const microphone = new Track('audio')
    const first = media(microphone, 'video')
    await simplePeer.sendWebcam(first, null)
    const slot = peer.addStream.mock.calls[0][0]
    const [audio, video] = [slot.getAudioTracks()[0], slot.getVideoTracks()[0]]

    const second = media(microphone, 'video')
    await simplePeer.sendWebcam(second, first)

    expect(peer.addStream).toHaveBeenCalledTimes(1)
    expect(peer.removeStream).not.toHaveBeenCalled()
    expect(peer.addTrack).not.toHaveBeenCalled()
    expect(peer.replaceTrack.mock.calls).toEqual([[video, slot.getVideoTracks()[0], slot]])
    expect(video.stop).toHaveBeenCalled()
    expect(slot.getAudioTracks()).toEqual([audio])
    expect(peer.streamMap.get(second)).toBe(slot)
    expect(peer.streamMap.size).toBe(1)
    expect(sent.at(-1)).toMatchObject({ action: 'stream-tracks', streamID: slot.id, type: 'webcam', tracks: { audio: true, video: true } })
  })

  test('Keeps the sender through everything being turned off and on again', async () => {
    const { simplePeer, peer, sent } = await setUp()
    const first = media('video')
    await simplePeer.sendWebcam(first, null)
    const slot = peer.addStream.mock.calls[0][0]
    const original = slot.getVideoTracks()[0]

    await simplePeer.sendWebcam(null, first)
    expect(peer.replaceTrack).toHaveBeenLastCalledWith(original, null, slot)
    expect(actions(sent).slice(-2)).toEqual(['stream-tracks', 'no-stream'])
    expect(simplePeer.streamInfo[slot.id]).toBeUndefined()

    await simplePeer.sendWebcam(media('video'), null)
    expect(peer.replaceTrack).toHaveBeenLastCalledWith(original, slot.getVideoTracks()[0], slot)
    expect(peer.addStream).toHaveBeenCalledTimes(1)
    expect(peer.addTrack).not.toHaveBeenCalled()
  })

  test('Adds a sender only for a kind it has never sent', async () => {
    const { simplePeer, peer } = await setUp()
    const first = media('audio')
    await simplePeer.sendWebcam(first, null)
    await simplePeer.sendWebcam(media(first.getAudioTracks()[0], 'video'), first)
    const slot = peer.addStream.mock.calls[0][0]
    expect(peer.addTrack.mock.calls).toEqual([[slot.getVideoTracks()[0], slot]])
    expect(peer.replaceTrack).not.toHaveBeenCalled()
  })

  test('Removing a stream that was already replaced changes nothing', async () => {
    const { simplePeer, peer, sent } = await setUp()
    const first = media('video')
    const second = media('video')
    await simplePeer.sendWebcam(first, null)
    await simplePeer.sendWebcam(second, first)
    const messages = sent.length
    await simplePeer.sendWebcam(null, first)
    expect(sent.length).toBe(messages)
    expect(peer.streamMap.get(second)).toBeDefined()
  })

  test('A new track stays paused for a peer that paused it', async () => {
    const { simplePeer, peer } = await setUp()
    const first = media('video')
    await simplePeer.sendWebcam(first, null)
    await peer.emit('data', JSON.stringify({ action: 'pauseConsumer', type: 'webcam', kind: 'video' }))
    await simplePeer.sendWebcam(null, first)
    await simplePeer.sendWebcam(media('video'), null)
    const slot = peer.addStream.mock.calls[0][0]
    expect(slot.getVideoTracks()[0].enabled).toBe(false)
  })

  test('Gives a peer that cannot reuse senders a new stream, as before', async () => {
    const { simplePeer, peer, sent } = await setUp({})
    const first = media('video')
    await simplePeer.sendWebcam(first, null)
    await simplePeer.sendWebcam(media('video'), first)
    expect(peer.addStream).toHaveBeenCalledTimes(2)
    expect(peer.removeStream).toHaveBeenCalledTimes(1)
    expect(peer.replaceTrack).not.toHaveBeenCalled()
    expect(actions(sent)).not.toContain('stream-tracks')
  })

  test('Announces only the tracks the peer says it is sending', async () => {
    const { simplePeer, peer } = await setUp()
    const native = media('audio', 'video')
    const [audio, video] = native.getTracks()
    const handlers: Record<string, (...args: any[]) => any> = {}
    const other = new FakePeer() as any
    other.send = peer.send
    const on = other.on.bind(other)
    other.on = (evt: string, cb: any) => {
      if (evt === 'track') handlers.track = cb
      return on(evt, cb)
    }
    other.send = vi.fn((data: string) => {
      const { action, nonce } = JSON.parse(data)
      if (action === 'get-stream-info') {
        other.emit('data', JSON.stringify({ action: 'stream-info', nonce, type: 'webcam' }))
      }
    })
    await simplePeer.setupPeer(other, { userIdentifier: 'other' } as any, 'other')
    await handlers.track(audio, native)
    await handlers.track(video, native)

    const announced: any[] = []
    simplePeer.on('stream', (e: any) => { announced.push(e) })
    const say = async (tracks: any, extra: any = {}) => {
      await other.emit('data', JSON.stringify({ action: 'stream-tracks', streamID: native.id, type: 'webcam', tracks, ...extra }))
      await new Promise(resolve => setTimeout(resolve, 0))
    }

    await say({ audio: true, video: false }, { audioPaused: true })
    expect(announced.at(-1).stream.getTracks()).toEqual([audio])
    expect(announced.at(-1).stream).not.toBe(native)
    expect(announced.at(-1).metadata).toMatchObject({ type: 'webcam', audioPaused: true })

    simplePeer.remoteStreamInfo[native.id].volume = 0.7
    await say({ audio: false, video: false })
    expect(simplePeer.remoteStreamInfo[native.id].volume).toBeUndefined()
    await other.emit('data', JSON.stringify({ action: 'no-stream', type: 'webcam' }))
    expect(announced.length).toBe(1)

    // A late report from the browser must not bring the stream back
    const onTrack = vi.fn()
    simplePeer.on('track', onTrack)
    await handlers.track(video, native)
    expect(onTrack).not.toHaveBeenCalled()

    await say({ audio: true, video: true })
    expect(announced.at(-1).stream.getTracks()).toEqual([audio, video])
    expect(simplePeer.remoteStreamInfo[native.id]).toMatchObject({ type: 'webcam', peer: other })
  })

  test('Forgets a reused stream every time it is turned off', async () => {
    const { simplePeer, peer } = await setUp()
    peer.metadata = { userIdentifier: 'remote' }
    const emit = async (data: any) => {
      await peer.emit('data', JSON.stringify(data))
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    for (let i = 0; i < 2; i++) {
      // The browser reports the stream only the first time
      simplePeer.remoteStreamInfo.reused = { peer, type: 'webcam', stream: media(), videoPaused: false, audioPaused: false }
      await emit({ action: 'no-stream', type: 'webcam' })
      expect(simplePeer.remoteStreamInfo.reused).toBeUndefined()
    }
  })

  test('Does not record a stream the sender has already stopped', async () => {
    const { simplePeer, peer } = await setUp()
    const screen = { peer, type: 'screen', stream: media(), videoPaused: false, audioPaused: false }
    simplePeer.remoteStreamInfo.screen = screen
    // The sender no longer knows the stream by the time we ask about it
    peer.send = vi.fn((data: string) => {
      const { nonce } = JSON.parse(data)
      setTimeout(() => peer.emit('data', JSON.stringify({ action: 'stream-info', nonce, type: null })), 0)
    })
    await simplePeer._getRemoteStreamInfo(peer, media('video'))
    expect(Object.values(simplePeer.remoteStreamInfo)).toEqual([screen])
  })

  test('Sending a stream again replaces its volume meter instead of adding one', async () => {
    const { simplePeer } = await setUp()
    const stream = media('video')
    await simplePeer.sendWebcam(stream, null)
    const destroy = vi.fn(async () => {})
    simplePeer.streamInfo[stream.id].destroy = destroy
    await simplePeer.sendWebcam(stream, null)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(simplePeer.streams).toEqual([stream])
  })
})
