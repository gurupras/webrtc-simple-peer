import deepmerge from 'deepmerge'
import { nanoid } from 'nanoid'
import SimpleSignalClient, { Socket as SignalSocket, Request, Instance } from '@gurupras/simple-signal-client'
import { AbstractWebRTC } from '@gurupras/abstract-webrtc'
import AsyncLock from 'async-lock'
import { VolumeMeter } from './volume-meter.js'
import { CustomSimplePeerOptions, Metadata, Peer, RemoteStreamInfo, StreamInfo, WrappedSignalSocket } from './types.js'

export const defaultOpts: CustomSimplePeerOptions = {
  peerOpts: {
    config: {
      iceTransportPolicy: 'all'
    },
    offerOptions: {
      offerToReceiveAudio: true,
      offerToReceiveVideo: true
    },
    answerOptions: {
      offerToReceiveAudio: true,
      offerToReceiveVideo: true
    },
    trickle: true
  },
  requestTimeoutMS: 2000,
  volumesEventInterval: 3000
}
/** For each source track, the clones of it that are being sent to peers */
const clonesBySource = new WeakMap<MediaStreamTrack, Set<MediaStreamTrack>>()
const siblingsByClone = new WeakMap<MediaStreamTrack, Set<MediaStreamTrack>>()

/** Clone a track for one peer. The clone stops when its source does. */
function cloneTrack (track: MediaStreamTrack): MediaStreamTrack {
  let clones = clonesBySource.get(track)
  if (!clones) {
    // Hooked once per source track, however many peers it is sent to
    const created = new Set<MediaStreamTrack>()
    const stopClones = () => {
      created.forEach(clone => clone.stop())
      created.clear()
    }
    const stop = track.stop.bind(track)
    track.stop = () => {
      stop()
      stopClones()
    }
    track.addEventListener('ended', stopClones)
    clonesBySource.set(track, created)
    clones = created
  }
  const clone = track.clone()
  clone.enabled = track.enabled
  clones.add(clone)
  siblingsByClone.set(clone, clones)
  return clone
}

function releaseClone (clone: MediaStreamTrack): void {
  clone.stop()
  siblingsByClone.get(clone)?.delete(clone)
}

/** Stop the clones that made up a stream no longer being sent */
function releaseClonedStream (stream: MediaStream): void {
  stream.getTracks().forEach(releaseClone)
}

type Kind = 'audio' | 'video'
const KINDS: Kind[] = ['audio', 'video']

/**
 * Said in the signalling metadata by peers that understand `stream-tracks`, so
 * that we may change what an existing sender sends. Others get a new stream
 * every time.
 */
const TRACK_REUSE = 'track-reuse'

/** What we send one peer for one type of stream, kept for as long as the peer */
interface SenderSlot {
  /** The stream the peer knows. Holds the clones being sent right now */
  stream: MediaStream
  source: MediaStream | null
  senders: Partial<Record<Kind, {
    /** What `replaceTrack` knows this sender by: the last track it was given */
    key: MediaStreamTrack
    source: MediaStreamTrack | null
    clone: MediaStreamTrack | null
  }>>
  /** What the peer last asked for, which outlasts the tracks */
  consumerPaused: Record<Kind, boolean>
  /** Kinds the peer asked us to pause (`consumerPaused` also starts out set) */
  held: Record<Kind, boolean>
}
const senderSlots = new WeakMap<Peer, Map<string, SenderSlot>>()

/** A stream a peer sends us */
interface IncomingStream {
  tracks: Partial<Record<Kind, MediaStreamTrack>>
  /** Set once the peer has changed what it sends on this stream */
  state?: { type: string, tracks: Record<Kind, boolean>, videoPaused?: boolean, audioPaused?: boolean }
}
const incomingStreams = new WeakMap<Peer, Map<string, IncomingStream>>()

function incomingStream (peer: Peer, streamID: string): IncomingStream {
  let streams = incomingStreams.get(peer)
  if (!streams) {
    streams = new Map()
    incomingStreams.set(peer, streams)
  }
  let incoming = streams.get(streamID)
  if (!incoming) {
    incoming = { tracks: {} }
    streams.set(streamID, incoming)
  }
  return incoming
}

/**
 * The tracks a peer is sending right now, as a new stream: the one the browser
 * holds keeps every track it ever had. `undefined` if there are none.
 */
function currentView ({ tracks, state }: IncomingStream): MediaStream | undefined {
  const live = KINDS.filter(kind => state?.tracks[kind]).map(kind => tracks[kind]).filter(Boolean) as MediaStreamTrack[]
  return live.length ? new MediaStream(live) : undefined
}

/** Delays between tries at a lost peer, doubling up to the maximum */
const RETRY_MS = 1000
const MAX_RETRY_MS = 30000
/** A connection that lasted this long has its next loss retried from the start */
const STABLE_MS = 30000
/** The reason given for turning down an offer that crossed with our own */
const GLARE = 'ERR_GLARE'
/** How long ICE may stay `disconnected` before the app is told. Brief gaps heal unnoticed */
const INTERRUPTED_MS = 3000

/** Where a peer's connection came from */
interface Origin {
  /** The peer's socket ID, which is what the signalling server lists */
  socketID: string
  since: number
  /** Tries it took, to carry on from if it does not last */
  attempts: number
}

/** A peer we were connected to and are trying to get back */
interface Lost {
  socketID: string
  attempts: number
  /** Its delay is over: dial it if the room still has it */
  due: boolean
  timer?: ReturnType<typeof setTimeout>
}

class SimplePeer extends AbstractWebRTC {
  peers: { [peerID: string]: Peer }
  discoveryIDToPeer: { [discoveryID: string]: Peer }
  streams: MediaStream[]
  streamInfo: { [streamId: string]: StreamInfo }
  remoteStreamInfo: { [streamId: string]: RemoteStreamInfo }
  lock: AsyncLock
  private _signalClient?: SimpleSignalClient
  /** Clients replaced by `updateSocket`. Their peers live on until `destroy` */
  private retiredSignalClients: SimpleSignalClient[]
  private destroyed: boolean
  private origins: WeakMap<Peer, Origin>
  /** Peers we close ourselves to make way for a new connection */
  private superseded: WeakSet<Peer>
  /** Keyed by user */
  private lost: Map<string, Lost>
  /** Users whose connection we reported as interrupted */
  private interrupted: Set<string>
  /** Socket IDs we have an offer out to, and ones we are answering */
  private dialling: Set<string>
  private accepting: Set<string>
  /** Why we asked who is in the room, to know whom to dial from the answer */
  private askedByApp: boolean
  private askedToReconnect: boolean
  volumesEventInterval?: NodeJS.Timeout

  constructor (options: CustomSimplePeerOptions, socket: SignalSocket, userIdentifier: string) {
    options = deepmerge(defaultOpts, options)
    super(options, socket, userIdentifier)

    this.peers = {}
    this.discoveryIDToPeer = {}
    this.streams = []
    this.streamInfo = {}
    this.remoteStreamInfo = {}
    this.lock = new AsyncLock()
    this.retiredSignalClients = []
    this.destroyed = false
    this.origins = new WeakMap()
    this.superseded = new WeakSet()
    this.lost = new Map()
    this.interrupted = new Set()
    this.dialling = new Set()
    this.accepting = new Set()
    this.askedByApp = false
    this.askedToReconnect = false
  }

  get signalClient () {
    if (!this._signalClient) {
      throw new Error('signalClient is undefined. Was setup() called?')
    }
    return this._signalClient
  }

  set signalClient (v) {
    this._signalClient = v
  }

  /**
   * Update the socket connection. Streams being sent and existing peers are kept
   */
  async updateSocket (socket: SignalSocket): Promise<void> {
    if (socket === this.socket && this._signalClient) {
      return
    }
    this.socket = socket
    await this.setup()
  }

  /**
   * Set up the signaling client and event listeners
   */
  async setup (): Promise<void> {
    const { socket } = this

    // We cannot pass in this socket as-is because SimpleSignalClient does not give us an easy way to cleanly destroy without closing socket
    // As a result, we're going to pass in a socket-like item
    const signalSocket = wrapSocketForSignalClient(socket)
    const signalClient = new SimpleSignalClient(signalSocket)
    const { userIdentifier } = this

    signalClient.on('discover', async (peerIDs: string[] = []) => {
      const options = this.options as CustomSimplePeerOptions
      const { peerOpts } = options
      const connect = async (peerID: string) => {
        this.dialling.add(peerID)
        try {
          const { peer, metadata }: { peer: Instance, metadata: Metadata } = await signalClient.connect(peerID, {
            userIdentifier,
            features: [TRACK_REUSE]
          }, {
            ...peerOpts
          })
          await this.setupPeer(peer, metadata, metadata.userIdentifier, peerID)
        } catch (e: any) {
          // Not failures: we are answering their offer instead, or will try again
          const retrying = [...this.lost.values()].some(lost => lost.socketID === peerID)
          if (e?.metadata?.code !== GLARE && !retrying) {
            this._connectionFailed(signalClient, peerID, e)
          }
        } finally {
          this.dialling.delete(peerID)
        }
      }
      for (const peerID of this._peersToDial(peerIDs)) {
        connect(peerID)
      }
      this.emit('discover:complete')
    })

    signalClient.on('request', async (request: Request) => {
      const options = this.options as CustomSimplePeerOptions
      const { peerOpts } = options
      const { initiator, metadata: { userIdentifier: remoteUserIdentifier } } = request
      // Our offers crossed. Both sides keep the one from the lower socket ID
      if (this.dialling.has(initiator) && (this.socket as { id?: string }).id! < initiator) {
        request.reject({ code: GLARE })
        return
      }
      const oldPeer = this.discoveryIDToPeer[remoteUserIdentifier]
      const oldOrigin = oldPeer && this.origins.get(oldPeer)
      if (oldPeer) {
        this.superseded.add(oldPeer)
        try {
          oldPeer.destroy()
        } catch (e) {
        }
      }
      this.accepting.add(initiator)
      try {
        const { peer, metadata } = await request.accept({
          userIdentifier,
          features: [TRACK_REUSE]
        }, {
          ...peerOpts
        })
        await this.setupPeer(peer as Peer, metadata, remoteUserIdentifier, initiator)
      } catch (e) {
        // We gave up a connection for this one
        if (oldOrigin && signalClient === this._signalClient && !this.discoveryIDToPeer[remoteUserIdentifier]) {
          this._peerLost(oldPeer, remoteUserIdentifier, { ...oldOrigin, socketID: initiator })
        }
        this._connectionFailed(signalClient, remoteUserIdentifier, e)
      } finally {
        this.accepting.delete(initiator)
      }
    })

    if (this._signalClient) {
      this.retiredSignalClients.push(this._signalClient)
    }
    this._signalClient = signalClient
    this.destroyed = false
  }

  /**
   * Report a peer that could not be connected to
   * @private
   */
  _connectionFailed (signalClient: SimpleSignalClient, peerID: string, cause: any): void {
    // Destroying a client rejects whatever it still had pending, as expected
    if (signalClient !== this._signalClient) {
      return
    }
    this.emit('error', new PeerConnectionError(peerID, cause))
  }

  /**
   * Of the socket IDs in the room, the ones to make an offer to
   * @private
   */
  _peersToDial (peerIDs: string[]): string[] {
    const onlyLost = this.askedToReconnect && !this.askedByApp
    this.askedByApp = false
    this.askedToReconnect = false

    const due = new Set<string>()
    for (const [user, lost] of this.lost) {
      if (!peerIDs.includes(lost.socketID)) {
        this._forget(user)
        this.emit('peer:gone', { metadata: { userIdentifier: user } })
      } else if (lost.due) {
        lost.due = false
        due.add(lost.socketID)
      }
    }
    const connected = new Set(Object.values(this.peers).map(peer => this.origins.get(peer)?.socketID))
    return peerIDs.filter(id => (!onlyLost || due.has(id)) && !this.dialling.has(id) && !this.accepting.has(id) && !connected.has(id))
  }

  /**
   * A connection went away without our asking for it to
   * @private
   */
  _peerLost (peer: Peer, user: string, { socketID, since, attempts }: Origin): void {
    this._forget(user)
    const lost: Lost = { socketID, attempts: Date.now() - since < STABLE_MS ? attempts : 0, due: false }
    this.lost.set(user, lost)
    this._retryLater(user, lost)
    this.emit('peer:close', { peer, metadata: peer.metadata })
  }

  /**
   * @private
   */
  _retryLater (user: string, lost: Lost, delay = Math.min(RETRY_MS * 2 ** lost.attempts, MAX_RETRY_MS)): void {
    // Spread out, as everyone who lost the same peer starts at the same moment
    lost.timer = setTimeout(() => this._retry(user, lost), delay * (0.75 + Math.random() / 2))
  }

  /**
   * Ask whether a lost peer is still in the room. The answer dials it
   * @private
   */
  _retry (user: string, lost: Lost): void {
    const offline = (this.socket as { connected?: boolean }).connected === false
    if (offline || this.dialling.has(lost.socketID) || this.accepting.has(lost.socketID)) {
      this._retryLater(user, lost, RETRY_MS)
      return
    }
    lost.attempts++
    lost.due = true
    // Set up before asking, in case there is no answer
    this._retryLater(user, lost)
    this.askedToReconnect = true
    this.signalClient.discover()
  }

  /**
   * Stop trying for a user
   * @private
   */
  _forget (user: string): void {
    clearTimeout(this.lost.get(user)?.timer)
    this.lost.delete(user)
  }

  /**
   * Set up the interval for emitting volume events
   */
  setupVolumesEvent (): void {
    clearInterval(this.volumesEventInterval)
    this.volumesEventInterval = setInterval(() => {
      const volumes: { [userIdentifier: string]: { volume?: number } } = {}
      for (const entry of Object.values(this.remoteStreamInfo)) {
        const { peer: { metadata: { userIdentifier } }, volume } = entry
        volumes[userIdentifier] = { volume }
      }
      this.emit('volumes', volumes)
    }, this.options!.volumesEventInterval)
  }

  /**
   * Discover new peers
   */
  async discover (): Promise<void> {
    const promise = this.once('discover:complete')
    this.askedByApp = true
    this.signalClient.discover()
    await promise
  }

  /**
   * Set up a new peer connection
   */
  async setupPeer (peerRaw: Instance, metadata: Metadata, discoveryID: string, socketID?: string): Promise<void> {
    await this.lock.acquire('peers', async () => {
      const peer = peerRaw as Peer
      // It can close, or we can be destroyed, while this waits for the lock.
      // Its `close` has then already fired and would not clean up after us.
      if (this.destroyed || (peer as { destroyed?: boolean }).destroyed) {
        peer.destroy?.()
        return
      }
      peer.peerID = discoveryID // Expose a standard UID
      this.discoveryIDToPeer[discoveryID] = peer
      peer.streamMap = new Map()
      peer.metadata = metadata
      const lost = this.lost.get(discoveryID)
      this._forget(discoveryID)
      if (socketID) {
        this.origins.set(peer, { socketID, since: Date.now(), attempts: lost?.attempts ?? 0 })
      }
      peer.on('data', async (data: string | Buffer) => {
        let json: any
        try {
          json = JSON.parse(data.toString())
        } catch (e) {
          return this.emit('error', new BadDataError('', peer.peerID, data.toString()))
        }
        switch (json.action) {
          case 'no-stream': {
            const { type } = json
            // So that the browser reports a stream ID that comes back
            peer._remoteStreams.splice(0, peer._remoteStreams.length)
            // Not found through the list above: a reused stream is reported once
            for (const [id, entry] of Object.entries(this.remoteStreamInfo)) {
              if (entry.peer === peer && entry.type === type) {
                delete this.remoteStreamInfo[id]
              }
            }
            this.emit('no-stream', {
              peer,
              metadata,
              data: undefined
            })
            break
          }
          case 'stream-tracks': {
            const { streamID, type, tracks, videoPaused, audioPaused } = json
            const incoming = incomingStream(peer, streamID)
            incoming.state = { type, tracks, videoPaused, audioPaused }
            // Nothing will report on a microphone that is off
            if (!tracks.audio && this.remoteStreamInfo[streamID]) {
              this.remoteStreamInfo[streamID].volume = undefined
            }
            // Without a track yet, `track` announces it when it arrives
            const stream = currentView(incoming)
            if (stream) {
              this._rememberRemoteStream(peer, streamID, { type, stream, videoPaused, audioPaused })
              this.emit('stream', { peer, stream, metadata: { ...metadata, type, videoPaused, audioPaused } })
            }
            break
          }
          case 'get-stream-info': {
            const { nonce, streamID } = json
            const streamInfo = this.streamInfo[streamID] || {}
            const { type = null, videoPaused, audioPaused } = streamInfo
            peer.send(JSON.stringify({
              action: 'stream-info',
              nonce,
              type,
              videoPaused,
              audioPaused
            }))
            break
          }
          case 'pauseProducer': {
            const { type, kind } = json
            const info = this._getStreamInfo({ type, peer }, this.remoteStreamInfo)[0]
            if (!info) {
              console.warn('No stream found', { action: json.action, type, kind, peerID: peer.peerID })
              return
            }
            switch (kind) {
              case 'video':
                info.videoPaused = true
                break
              case 'audio':
                info.audioPaused = true
                break
            }
            this.emit('stream-update', { peer, metadata, data: info })
            break
          }
          case 'resumeProducer': {
            const { type, kind } = json
            const info = this._getStreamInfo({ type, peer }, this.remoteStreamInfo)[0]
            if (!info) {
              console.warn('No stream found', { action: json.action, type, kind, peerID: peer.peerID })
              return
            }
            switch (kind) {
              case 'video':
                info.videoPaused = false
                break
              case 'audio':
                info.audioPaused = false
                break
            }
            this.emit('stream-update', { peer, metadata, data: info })
            break
          }
          case 'pauseConsumer': {
            await this.lock.acquire([peer.peerID], async () => {
              const { type, kind } = json
              this._rememberConsumerRequest(peer, type, kind, true)
              const info = this._getStreamInfo({ type, peer }, this.streamInfo)[0]
              if (!info) {
                console.warn('No stream found', { action: json.action, type, kind, peerID: peer.peerID })
                return
              }
              const track = this._getTrack(type, kind, info)
              if (!track) {
                return
              }
              track.enabled = false
              switch (kind) {
                case 'audio':
                  info.consumerAudioPaused = true
                  break
                case 'video':
                  info.consumerVideoPaused = true
                  break
              }
              // `info` describes what WE send to this peer, so it is not a `stream-update` of theirs
              this.emit('consumer-update', { peer, metadata, data: info })
            })
            break
          }
          case 'resumeConsumer': {
            await this.lock.acquire([peer.peerID], async () => {
              const { type, kind } = json
              this._rememberConsumerRequest(peer, type, kind, false)
              const info = this._getStreamInfo({ type, peer }, this.streamInfo)[0]
              if (!info) {
                console.warn('No stream found', { action: json.action, type, kind, peerID: peer.peerID })
                return
              }
              const track = this._getTrack(type, kind, info)
              if (!track) {
                return
              }
              switch (kind) {
                case 'audio':
                  info.consumerAudioPaused = false
                  track.enabled = !info.audioPaused
                  break
                case 'video':
                  info.consumerVideoPaused = false
                  track.enabled = !info.videoPaused
                  break
              }
              // `info` describes what WE send to this peer, so it is not a `stream-update` of theirs
              this.emit('consumer-update', { peer, metadata, data: info })
            })
            break
          }
          case 'volume': {
            const { data: { streamID, volume } } = json
            if (this.remoteStreamInfo[streamID]) {
              this.remoteStreamInfo[streamID].volume = volume
            }
            break
          }
        }
      })
      const events = ['connect', 'close', 'signal', 'destroy', 'error', 'data']
      events.forEach(evt => {
        peer.on(evt, (data: any) => {
          // Its replacement is already in place, and this would be taken for that closing
          const current = this.discoveryIDToPeer[discoveryID]
          if ((evt === 'close' || evt === 'destroy') && current && current !== peer) {
            return
          }
          this.emit(evt, { peer, metadata, data })
        })
      }, this)
      // Track is special because it has a second argument
      peer.on('track', async (track: MediaStreamTrack, stream: MediaStream) => {
        const incoming = incomingStream(peer, stream.id)
        incoming.tracks[track.kind as Kind] = track
        try {
          const announced = await this._describeIncoming(peer, stream, incoming)
          if (announced) {
            const { view, ...info } = announced
            this.emit('track', { peer, track, stream: view, metadata: { ...metadata, ...info } })
          }
        } catch (e) {
          this.emit('error', e)
        }
      })

      peer.on('stream', async (stream: MediaStream) => {
        try {
          const announced = await this._describeIncoming(peer, stream, incomingStream(peer, stream.id))
          if (announced) {
            const { view, ...info } = announced
            this.emit('stream', { peer, stream: view, metadata: { ...metadata, ...info } })
          }
        } catch (e) {
          this.emit('error', e)
        }
      })

      const closePeer = () => {
        // A replacement for this user may already be registered under the same ID
        if (this.peers[peer.peerID] === peer) {
          delete this.peers[peer.peerID]
        }
        clearTimeout(quiet)
        const wasCurrent = this.discoveryIDToPeer[discoveryID] === peer
        if (wasCurrent) {
          // One we are replacing still owes the app a `peer:add`
          if (!this.superseded.has(peer)) {
            this.interrupted.delete(discoveryID)
          }
          delete this.discoveryIDToPeer[discoveryID]
        }
        // Delete all streamInfos that we have for this peer
        for (const { stream } of this._getStreamInfo({ peer })) {
          delete this.streamInfo[stream.id]
        }
        for (const { stream } of this._getStreamInfo({ peer }, this.remoteStreamInfo)) {
          delete this.remoteStreamInfo[stream.id]
        }
        peer.streamMap.forEach(releaseClonedStream)
        peer.streamMap.clear()

        const origin = this.origins.get(peer)
        if (wasCurrent && origin && !this.destroyed && !this.superseded.has(peer)) {
          this._peerLost(peer, discoveryID, origin)
        }
      }
      peer.on('destroy', closePeer)
      peer.on('close', closePeer)

      // ICE takes far longer to give up than a viewer takes to notice the picture has stopped
      let quiet: ReturnType<typeof setTimeout> | undefined
      peer.on('iceStateChange', (state: RTCIceConnectionState) => {
        if (this.destroyed || this.discoveryIDToPeer[discoveryID] !== peer) {
          return
        }
        if (state === 'disconnected') {
          quiet ??= setTimeout(() => {
            quiet = undefined
            if (!this.destroyed && this.discoveryIDToPeer[discoveryID] === peer) {
              this.interrupted.add(discoveryID)
              this.emit('peer:interrupted', { peer, metadata })
            }
          }, INTERRUPTED_MS)
        } else if (state === 'connected' || state === 'completed') {
          clearTimeout(quiet)
          quiet = undefined
          if (this.interrupted.delete(discoveryID)) {
            this.emit('peer:resumed', { peer, metadata })
          }
        }
      })

      this.peers[peer.peerID] = peer
      // `delete` first: it has to happen either way
      if (this.interrupted.delete(discoveryID) || lost) {
        this.emit('peer:add', { peer, metadata })
      }

      for (const stream of this.streams) {
        // Gone if we were destroyed part way through
        const info = this.streamInfo[stream.id]
        if (info) {
          await this._trySendStreamToPeer(peer, stream, null, info.type)
        }
      }
    })
  }

  /**
   * What to announce for a stream the browser reports. `undefined` if the peer
   * has meanwhile stopped sending on it
   * @private
   */
  async _describeIncoming (peer: Peer, stream: MediaStream, incoming: IncomingStream) {
    const info = await this._getRemoteStreamInfo(peer, stream)
    // Said after the answer to our question was given, so it is the newer
    const { state } = incoming
    const { type, videoPaused, audioPaused } = state ?? info
    if (!state) {
      return { view: stream, type, videoPaused, audioPaused }
    }
    const view = currentView(incoming)
    if (!view) {
      return undefined
    }
    this._rememberRemoteStream(peer, stream.id, { type, stream: view, videoPaused: !!videoPaused, audioPaused: !!audioPaused })
    return { view, type, videoPaused, audioPaused }
  }

  /**
   * Record a stream a peer sends us: one per peer and type
   * @private
   */
  _rememberRemoteStream (peer: Peer, streamID: string, info: Omit<RemoteStreamInfo, 'peer'>): void {
    for (const [id, entry] of Object.entries(this.remoteStreamInfo)) {
      if (id !== streamID && entry.peer === peer && entry.type === info.type) {
        delete this.remoteStreamInfo[id]
      }
    }
    this.remoteStreamInfo[streamID] = { ...this.remoteStreamInfo[streamID], peer, ...info }
  }

  /**
   * @private
   */
  _rememberConsumerRequest (peer: Peer, type: string, kind: Kind, paused: boolean): void {
    const slot = senderSlots.get(peer)?.get(type)
    if (slot) {
      slot.consumerPaused[kind] = paused
      slot.held[kind] = paused
    }
  }

  /**
   * Get remote stream info
   */
  async _getRemoteStreamInfo (peer: Peer, stream: MediaStream): Promise<{ type: string, videoPaused: boolean, audioPaused: boolean }> {
    // Per peer, so that one slow peer does not hold up everyone else's streams
    const info = await this.lock.acquire(`stream-event:${peer.peerID}`, async () => {
      const options = this.options as CustomSimplePeerOptions
      const { requestTimeoutMS } = options
      const nonce = nanoid()
      let timeout: ReturnType<typeof setTimeout> | undefined
      let onData: ((data: string | Buffer) => void) | undefined
      let json: { type: string, videoPaused: boolean, audioPaused: boolean }
      try {
        json = await new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new RequestTimedOutError('get-stream-info', peer.peerID)), requestTimeoutMS)
          onData = (data: string | Buffer) => {
            try {
              const response = JSON.parse(data.toString())
              if (response.action === 'stream-info' && response.nonce === nonce) {
                resolve(response)
              }
            } catch (e) {
              this.emit('error', new BadDataError('', peer.peerID, data.toString()))
            }
          }
          peer.on('data', onData)
          peer.send(JSON.stringify({
            action: 'get-stream-info',
            nonce,
            streamID: stream.id
          }))
        })
      } finally {
        clearTimeout(timeout)
        if (onData) {
          peer.off('data', onData)
        }
      }
      const { type, videoPaused, audioPaused } = json
      // No type: the sender stopped the stream before we asked about it
      if (type) {
        for (const { stream: { id: streamID } } of this._getStreamInfo({ peer, type }, this.remoteStreamInfo)) {
          if (streamID !== stream.id) {
            delete this.remoteStreamInfo[streamID]
          }
        }
        this.remoteStreamInfo[stream.id] = { peer, type, stream, videoPaused, audioPaused }
      }
      return json
    })
    return info
  }

  /**
   * Send a stream to all peers
   */
  async sendStream (newStream: MediaStream | null, oldStream: MediaStream | null, type: string): Promise<void> {
    let metered: StreamInfo | undefined
    // The bookkeeping shares the lock with `setupPeer`, so that a peer joining
    // now gets exactly the streams that are current
    await this.lock.acquire(['peers', 'sendStream'], async () => {
      if (this._signalClient) {
        for (const peer of Object.values(this.peers)) {
          await this._trySendStreamToPeer(peer, newStream, oldStream, type)
        }
      }
      // Anything recorded after `destroy` would never be released
      if (this.destroyed) {
        return
      }
      if (oldStream) {
        const oldStreamIndex = this.streams.indexOf(oldStream)
        if (oldStreamIndex >= 0) {
          this.streams.splice(oldStreamIndex, 1)
        }
        this.streamInfo[oldStream.id]?.destroy?.().catch(e => this.emit('error', e))
        delete this.streamInfo[oldStream.id]
      }
      if (newStream) {
        const info: StreamInfo = { type, stream: newStream }
        // The same stream may be sent again, and has one entry and one meter
        this.streamInfo[newStream.id]?.destroy?.().catch(e => this.emit('error', e))
        if (!this.streams.includes(newStream)) {
          this.streams.push(newStream)
        }
        this.streamInfo[newStream.id] = info
        if (newStream.getAudioTracks()[0]) {
          metered = info
        }
      }
    })
    // Outside the lock: loading the worklet must not hold up joining peers
    if (metered && this.streamInfo[metered.stream.id] === metered) {
      await this._startVolumeMeter(metered)
    }
  }

  /**
   * Tell peers how loud one of our streams is
   * @private
   */
  async _startVolumeMeter (info: StreamInfo): Promise<void> {
    const { stream } = info
    const volumeMeter = new VolumeMeter(stream, this.options!.volumeMeter)
    // eslint-disable-next-line prefer-const -- `destroy` may read it before it is set
    let interval: ReturnType<typeof setInterval> | undefined
    let stopped = false
    info.volumeMeter = volumeMeter
    // In place before `start` resolves, so that removing the stream meanwhile works
    info.destroy = async () => {
      stopped = true
      clearInterval(interval)
      await volumeMeter.stop()
    }
    try {
      await volumeMeter.start()
    } catch (e) {
      // Starting a meter that has been stopped is bound to fail
      if (stopped) {
        return
      }
      throw e
    }
    if (stopped) {
      return
    }
    interval = setInterval(async () => {
      const volume = await volumeMeter.getVolume()
      for (const peer of Object.values(this.peers)) {
        const clonedStream = peer.streamMap.get(stream)
        if (!clonedStream) {
          continue
        }
        try {
          peer.send(JSON.stringify({
            action: 'volume',
            data: {
              streamID: clonedStream.id,
              volume
            }
          }))
        } catch (e) {
          // The data channel is not open (yet, or any more)
        }
      }
    }, 1000)
    info.interval = interval as any
  }

  /**
   * `_sendStreamToPeer`, without letting one peer's failure affect the others
   * @private
   */
  async _trySendStreamToPeer (peer: Peer, newStream: MediaStream | null, oldStream: MediaStream | null, type: string): Promise<void> {
    try {
      await this._sendStreamToPeer(peer, newStream, oldStream, type)
    } catch (e) {
      this.emit('error', e)
    }
  }

  /**
   * Send a stream to a specific peer
   * @private
   */
  async _sendStreamToPeer (peer: Peer, newStream: MediaStream | null, oldStream: MediaStream | null, type: string): Promise<void> {
    if ((peer.metadata as { features?: string[] } | undefined)?.features?.includes(TRACK_REUSE)) {
      this._sendOnSlot(peer, newStream, oldStream, type)
      return
    }
    if (oldStream) {
      const clonedStream = peer.streamMap.get(oldStream)
      if (clonedStream) {
        delete this.streamInfo[clonedStream.id]
        peer.streamMap.delete(oldStream)
        try {
          peer.removeStream(clonedStream)
        } finally {
          releaseClonedStream(clonedStream)
        }
      }
    }
    if (newStream) {
      const clonedTracks = [...newStream.getTracks()].map(cloneTrack)
      const clonedStream = new MediaStream(clonedTracks)
      const videoTrack = clonedStream.getVideoTracks()[0]
      const audioTrack = clonedStream.getAudioTracks()[0]
      this.streamInfo[clonedStream.id] = {
        peer,
        type,
        stream: clonedStream,
        videoPaused: videoTrack && !videoTrack.enabled,
        audioPaused: audioTrack && !audioTrack.enabled,
        consumerVideoPaused: true,
        consumerAudioPaused: true
      }
      peer.streamMap.set(newStream, clonedStream)
      peer.addStream(clonedStream)
    }

    if (!newStream || newStream.getTracks().length === 0) {
      peer.send(JSON.stringify({
        action: 'no-stream',
        type
      }))
    }
  }

  /**
   * Send a stream to a peer on the senders it already has for this type, so
   * that restarting a device neither adds to the connection nor renegotiates it
   * @private
   */
  _sendOnSlot (peer: Peer, newStream: MediaStream | null, oldStream: MediaStream | null, type: string): void {
    const connection = peer as Peer & {
      addTrack: (track: MediaStreamTrack, stream: MediaStream) => void
      replaceTrack: (oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack | null, stream: MediaStream) => void
    }
    let slots = senderSlots.get(peer)
    if (!slots) {
      slots = new Map()
      senderSlots.set(peer, slots)
    }
    let slot = slots.get(type)
    // Removing a stream that has already been replaced changes nothing
    if (!newStream && slot?.source && slot.source !== oldStream) {
      return
    }

    const tracks = newStream?.getTracks() ?? []
    const isNew = !slot
    if (!slot) {
      if (tracks.length === 0) {
        peer.send(JSON.stringify({ action: 'no-stream', type }))
        return
      }
      slot = {
        stream: new MediaStream([]),
        source: null,
        senders: {},
        consumerPaused: { audio: true, video: true },
        held: { audio: false, video: false }
      }
    }

    const { stream } = slot
    for (const kind of KINDS) {
      const source = tracks.find(track => track.kind === kind) ?? null
      const sender = slot.senders[kind]
      if (source === (sender?.source ?? null)) {
        continue
      }
      let clone: MediaStreamTrack | null = null
      if (source) {
        clone = cloneTrack(source)
        clone.enabled = source.enabled && !slot.held[kind]
      }
      const previous = sender?.clone
      if (sender) {
        connection.replaceTrack(sender.key, clone, stream)
        sender.source = source
        sender.clone = clone
        sender.key = clone ?? sender.key
      } else if (clone) {
        slot.senders[kind] = { key: clone, source, clone }
        // The first tracks are added together, as a stream, below
        if (!isNew) {
          connection.addTrack(clone, stream)
        }
      }
      if (previous) {
        stream.removeTrack(previous)
        releaseClone(previous)
      }
      if (clone) {
        stream.addTrack(clone)
      }
    }

    const sending = { audio: !!slot.senders.audio?.clone, video: !!slot.senders.video?.clone }
    const active = sending.audio || sending.video
    const videoPaused = sending.video && !slot.senders.video!.source!.enabled
    const audioPaused = sending.audio && !slot.senders.audio!.source!.enabled

    for (const [source, sent] of peer.streamMap) {
      if (sent === stream) {
        peer.streamMap.delete(source)
      }
    }
    slot.source = active ? newStream : null
    if (active) {
      peer.streamMap.set(newStream!, stream)
      this.streamInfo[stream.id] = {
        peer,
        type,
        stream,
        videoPaused,
        audioPaused,
        consumerVideoPaused: slot.consumerPaused.video,
        consumerAudioPaused: slot.consumerPaused.audio
      }
    } else {
      delete this.streamInfo[stream.id]
    }

    if (isNew) {
      slots.set(type, slot)
      peer.addStream(stream)
      return
    }
    peer.send(JSON.stringify({ action: 'stream-tracks', streamID: stream.id, type, tracks: sending, videoPaused, audioPaused }))
    if (!active) {
      peer.send(JSON.stringify({ action: 'no-stream', type }))
    }
  }

  /**
   * Send a screen-sharing stream
   */
  async sendScreen (newStream: MediaStream | null, oldStream: MediaStream | null): Promise<void> {
    return this.sendStream(newStream, oldStream, 'screen')
  }

  /**
   * Send a webcam stream
   */
  async sendWebcam (newStream: MediaStream | null, oldStream: MediaStream | null): Promise<void> {
    return this.sendStream(newStream, oldStream, 'webcam')
  }

  /**
   * Stop the screen-sharing stream
   */
  async stopScreen (): Promise<void> {
    // Do nothing. This is expected to be handled by the application
  }

  /**
   * Update the volume of a remote stream
   */
  async updateVolume (volume: number, userIdentifier: string, type: string) {
    if (!type) {
      throw new Error('Must specify type')
    }
    const peer = this.discoveryIDToPeer[userIdentifier]
    if (!peer) {
      return
    }
    const streamInfo = this._getStreamInfo({ peer, type }, this.remoteStreamInfo)[0]
    if (!streamInfo) {
      return
    }
    const { stream } = streamInfo
    // 'volume' is not a standard property on MediaStream. This might be from a library or a custom extension.
    // I'll assume it's a function for now based on the usage `stream.volume(volume)`.
    if (stream && (stream as any).volume) {
      (stream as any).volume(volume)
    }
  }

  /**
   * Get stream info based on filters
   * @private
   */
  _getStreamInfo (filters: Record<string, any>, streamInfo = this.streamInfo) {
    return Object.values(streamInfo).filter(entry => {
      for (const [k, v] of Object.entries(filters)) {
        if (entry[k as keyof StreamInfo] !== v) {
          return false
        }
      }
      return true
    })
  }

  /**
   * Get a track from a stream
   * @private
   */
  _getTrack (type: string, kind: 'audio' | 'video', info?: StreamInfo): MediaStreamTrack | undefined {
    if (!info) {
      info = this._getStreamInfo({ type })[0]
    }
    if (!info) {
      throw new Error(`Did not find producer of type=${type}`)
    }
    const { stream } = info
    if (!stream) {
      throw new Error(`Did not find stream of type=${type}`)
    }
    let track: MediaStreamTrack | undefined
    switch (kind) {
      case 'video':
        track = stream.getVideoTracks()[0]
        break
      case 'audio':
        track = stream.getAudioTracks()[0]
        break
    }
    return track
  }

  /**
   * Send a request to pause or resume a producer
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   * @param {string} action - The action to perform ('pauseProducer' or 'resumeProducer')
   * @param {boolean} pausedState - The new paused state
   * @private
   */
  _producerRequest (type: string, kind: 'audio' | 'video', action: 'pauseProducer' | 'resumeProducer', pausedState: boolean): void {
    const infos = this._getStreamInfo({ type })
    if (infos.length === 0) {
      throw new Error(`Did not find producer of type=${type}`)
    }
    infos.forEach(info => {
      const track = this._getTrack(type, kind, info)
      if (!track) {
        return
      }
      switch (kind) {
        case 'audio':
          info.audioPaused = pausedState
          track.enabled = !info.audioPaused && !info.consumerAudioPaused
          break
        case 'video':
          info.videoPaused = pausedState
          track.enabled = !info.videoPaused && !info.consumerVideoPaused
          break
      }
    })
    Object.values(this.peers).forEach(async peer => {
      try {
        await peer.send(JSON.stringify({ action, kind, type }))
      } catch (e) {
      }
    })
  }

  /**
   * Pause a producer
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   */
  pauseProducer (type: string, kind: 'audio' | 'video'): void {
    return this._producerRequest(type, kind, 'pauseProducer', true)
  }

  /**
   * Resume a producer
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   */
  resumeProducer (type: string, kind: 'audio' | 'video'): void {
    return this._producerRequest(type, kind, 'resumeProducer', false)
  }

  /**
   * Send a request to pause or resume a consumer
   * @param {string} remotePeerID - The remote peer's ID
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   * @param {string} action - The action to perform ('pauseConsumer' or 'resumeConsumer')
   * @private
   */
  async _consumerRequest (remotePeerID: string, type: string, kind: 'audio' | 'video', action: 'pauseConsumer' | 'resumeConsumer'): Promise<void> {
    await this.lock.acquire([remotePeerID], async () => {
      const infos = this._getStreamInfo({ type }, this.remoteStreamInfo)
      if (infos.length === 0) {
        throw new Error(`Did not find consumer of type=${type}`)
      }
      const peer = this.peers[remotePeerID]
      if (!peer) {
        throw new Error(`Did not find peer with peerID '${remotePeerID}'`)
      }
      try {
        await peer.send(JSON.stringify({ action, kind, type }))
      } catch (e) {
      }
    })
  }

  /**
   * Pause a consumer
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   * @param {string} remotePeerID - The remote peer's ID
   */
  pauseConsumer (type: string, kind: 'audio' | 'video', remotePeerID: string): Promise<void> {
    return this._consumerRequest(remotePeerID, type, kind, 'pauseConsumer')
  }

  /**
   * Resume a consumer
   * @param {string} type - The type of stream
   * @param {string} kind - The kind of track
   * @param {string} remotePeerID - The remote peer's ID
   */
  resumeConsumer (type: string, kind: 'audio' | 'video', remotePeerID: string): Promise<void> {
    return this._consumerRequest(remotePeerID, type, kind, 'resumeConsumer')
  }

  /**
   * Destroy the SimplePeer instance and clean up resources
   */
  async destroy (): Promise<void> {
    this.destroyed = true
    clearInterval(this.volumesEventInterval)
    for (const user of [...this.lost.keys()]) {
      this._forget(user)
    }
    // Our own streams hold the volume meters: collect them before forgetting them
    const promises = Object.values(this.streamInfo).map(entry => entry.destroy?.())
    this.streams = []
    this.streamInfo = {}
    this.remoteStreamInfo = {}
    for (const peer of Object.values(this.peers)) {
      peer.streamMap?.forEach(releaseClonedStream)
      peer.streamMap?.clear()
    }

    const signalClients = [...this.retiredSignalClients, this._signalClient]
    this.retiredSignalClients = []
    // Unset first, so that what destroying rejects is not reported as a failure
    this._signalClient = undefined
    signalClients.forEach(signalClient => signalClient?.destroy())
    await Promise.allSettled(promises)
  }
}

function wrapSocketForSignalClient (socket: SignalSocket): WrappedSignalSocket {
  const signalSocket: WrappedSignalSocket = {
    listeners: new Map(),
    close () {
      for (const evt of this.listeners.keys()) {
        const cbSet = this.listeners.get(evt)
        cbSet?.forEach(cb => socket.off(evt, cb))
      }
    },
    on (evt: string, cb: (...args: any[]) => void) {
      let cbSet = this.listeners.get(evt)
      if (!cbSet) {
        cbSet = new Set()
        this.listeners.set(evt, cbSet)
      }
      cbSet.add(cb)
      socket.on(evt, cb)
      return this
    },
    off (evt: string, cb: (...args: any[]) => void) {
      socket.off(evt, cb)
      const cbSet = this.listeners.get(evt)
      if (cbSet) {
        cbSet.delete(cb)
        if (cbSet.size === 0) {
          this.listeners.delete(evt)
        }
      }
      return this
    },
    emit (evt: string, ...args: any[]) {
      socket.emit(evt, ...args)
      return this
    }
  }
  return signalSocket
}

class BadDataError extends Error {
  constructor (action: string, peerID: string, data?: string) {
    let msg = `Received bad data from peer-${peerID}: action=${action}`
    if (data) {
      msg += ` data=${data}`
    }
    super(msg)
  }
}

class PeerConnectionError extends Error {
  /** e.g. ERR_CONNECTION_TIMEOUT, ERR_PREMATURE_CLOSE, or the code the other side rejected with */
  code?: string

  constructor (public peerID: string, cause?: any) {
    super(cause?.metadata?.message || cause?.message || `Could not connect to peer-${peerID}`)
    this.name = 'PeerConnectionError'
    this.code = cause?.metadata?.code
  }
}

class RequestTimedOutError extends Error {
  constructor (action: string, peerID: string) {
    super(`Request timed out when attempting to contact peer-${peerID}: action=${action}`)
  }
}

export {
  SimplePeer,
  wrapSocketForSignalClient,
  BadDataError,
  RequestTimedOutError,
  PeerConnectionError
}
