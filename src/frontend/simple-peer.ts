import deepmerge from 'deepmerge'
import { nanoid } from 'nanoid'
import SimpleSignalClient, { Socket as SignalSocket, Request, Instance } from '@gurupras/simple-signal-client'
import { Options as SimplePeerOptions } from 'simple-peer'
import { AbstractWebRTC } from '@gurupras/abstract-webrtc'
import AsyncLock from 'async-lock'
import { VolumeMeter } from './volume-meter.js'

// Define interfaces for complex types

interface CustomSimplePeerOptions extends SimplePeerOptions {
  peerOpts?: {
    config?: RTCConfiguration;
    offerOptions?: RTCOfferOptions;
    answerOptions?: RTCAnswerOptions;
    trickle?: boolean;
  };
  requestTimeoutMS?: number;
  volumesEventInterval?: number;
  volumeMeter?: any; // Or a more specific type if available
}

// A minimal interface for a socket.io-like socket
interface Socket extends SignalSocket {
}

// Interface for the wrapped socket for SimpleSignalClient
interface WrappedSignalSocket extends Socket {
  listeners: Map<string, Set<(...args: any[]) => void>>;
  close(): void;
}

// Interface for the peer object from simple-signal-client, with our extensions
interface Peer extends Instance {
  peerID: string;
  streamMap: Map<MediaStream, MediaStream>;
  metadata: Metadata;
  _remoteStreams: MediaStream[];
  send(data: string): Promise<void>; // simple-peer uses it like this
}

interface Metadata {
  userIdentifier: string;
  type?: string;
  videoPaused?: boolean;
  audioPaused?: boolean;
}

interface StreamInfo {
  peer?: Peer;
  type: string;
  stream: MediaStream;
  videoPaused?: boolean;
  audioPaused?: boolean;
  consumerVideoPaused?: boolean;
  consumerAudioPaused?: boolean;
  volumeMeter?: VolumeMeter;
  interval?: NodeJS.Timeout;
  destroy?: () => Promise<void>;
}

interface RemoteStreamInfo {
  peer: Peer;
  type: string;
  stream: MediaStream;
  videoPaused: boolean;
  audioPaused: boolean;
  volume?: number;
}

class SimplePeer extends AbstractWebRTC {
  peers: { [peerID: string]: Peer }
  discoveryIDToPeer: { [discoveryID: string]: Peer }
  streams: MediaStream[]
  streamInfo: { [streamId: string]: StreamInfo }
  remoteStreamInfo: { [streamId: string]: RemoteStreamInfo }
  lock: AsyncLock
  private _signalClient?: SimpleSignalClient
  volumesEventInterval?: NodeJS.Timeout

  constructor (options: CustomSimplePeerOptions, socket: Socket, userIdentifier: string) {
    const defaultOpts: CustomSimplePeerOptions = {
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
    options = deepmerge(defaultOpts, options)
    super(options, socket, userIdentifier)

    this.peers = {}
    this.discoveryIDToPeer = {}
    this.streams = []
    this.streamInfo = {}
    this.remoteStreamInfo = {}
    this.lock = new AsyncLock()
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
   * Update the socket connection
   */
  async updateSocket (socket: Socket): Promise<void> {
    this.socket = socket
    // Save all the streams that are currently being sent out
    const streams = this.streams
    const streamInfo: { [streamId: string]: StreamInfo } = {}
    streams.forEach(stream => {
      streamInfo[stream.id] = this.streamInfo[stream.id]
    })
    // Restore streams currently being sent out so that new connections
    // automatically get these streams
    this.streams = streams
    this.streamInfo = streamInfo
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
      for (const peerID of peerIDs) {
        signalClient.connect(peerID, {
          userIdentifier
        }, {
          ...peerOpts
        }).then(async ({ peer, metadata }: { peer: Instance, metadata: Metadata }) => {
          const { userIdentifier: remoteUserIdentifier } = metadata
          await this.setupPeer(peer, metadata, remoteUserIdentifier)
        })
      }
    })
    this._signalClient = signalClient

    signalClient.on('request', async (request: Request) => {
      const options = this.options as CustomSimplePeerOptions
      const { peerOpts } = options
      const { metadata: { userIdentifier: remoteUserIdentifier } } = request
      const oldPeer = this.discoveryIDToPeer[remoteUserIdentifier]
      if (this.discoveryIDToPeer[remoteUserIdentifier]) {
        try {
          oldPeer.destroy()
        } catch (e) {
        }
      }
      const { peer, metadata } = await request.accept({
        userIdentifier
      }, {
        ...peerOpts
      })
      await this.setupPeer(peer as Peer, metadata, remoteUserIdentifier)
    })
  }

  /**
   * Set up the interval for emitting volume events
   */
  setupVolumesEvent (): void {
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
    this.signalClient.discover()
  }

  /**
   * Set up a new peer connection
   */
  async setupPeer (peerRaw: Instance, metadata: Metadata, discoveryID: string): Promise<void> {
    await this.lock.acquire('peers', async () => {
      const peer = peerRaw as Peer
      peer.peerID = discoveryID // Expose a standard UID
      this.discoveryIDToPeer[discoveryID] = peer
      peer.streamMap = new Map()
      peer.metadata = metadata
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
            const remoteStreamIDs = peer._remoteStreams.map(x => x.id)
            peer._remoteStreams.splice(0, peer._remoteStreams.length)
            for (const remoteStreamID of remoteStreamIDs) {
              const entry = this.remoteStreamInfo[remoteStreamID]
              if (!entry || entry.type !== type) {
                continue
              }
              delete this.remoteStreamInfo[remoteStreamID]
            }
            this.emit('no-stream', {
              peer,
              metadata,
              data: undefined
            })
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
              this.emit('stream-update', { peer, metadata, data: info })
            })
            break
          }
          case 'resumeConsumer': {
            await this.lock.acquire([peer.peerID], async () => {
              const { type, kind } = json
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
              this.emit('stream-update', { peer, metadata, data: info })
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
          this.emit(evt, { peer, metadata, data })
        })
      }, this)
      // Track is special because it has a second argument
      peer.on('track', async (track: MediaStreamTrack, stream: MediaStream) => {
        try {
          const info = await this._getRemoteStreamInfo(peer, stream)
          const { type, videoPaused, audioPaused } = info
          // await this.onRemoteTrack(track, stream, info); // onRemoteTrack is not defined in the provided code
          this.emit('track', { peer, track, stream, metadata: { ...metadata, type, videoPaused, audioPaused } })
        } catch (e) {
          this.emit('error', e)
        }
      })

      peer.on('stream', async (stream: MediaStream) => {
        try {
          const info = await this._getRemoteStreamInfo(peer, stream)
          const { type, videoPaused, audioPaused } = info
          this.emit('stream', { peer, stream, metadata: { ...metadata, type, videoPaused, audioPaused } })
        } catch (e) {
          this.emit('error', e)
        }
      })

      const closePeer = () => {
        delete this.peers[peer.peerID]
        delete this.discoveryIDToPeer[discoveryID]
        // Delete all streamInfos that we have for this peer
        const infos = this._getStreamInfo({ peer })
        infos.forEach(info => {
          const { stream: { id: streamID } } = info
          delete this.streamInfo[streamID]
        })
      }
      peer.on('destroy', closePeer)
      peer.on('close', closePeer)

      this.peers[peer.peerID] = peer

      await Promise.all(this.streams.map(stream => this._sendStreamToPeer(peer, stream, null, this.streamInfo[stream.id].type)))
    })
  }

  /**
   * Get remote stream info
   */
  async _getRemoteStreamInfo (peer: Peer, stream: MediaStream): Promise<{ type: string, videoPaused: boolean, audioPaused: boolean }> {
    const info = await this.lock.acquire('stream-event', async () => {
      const options = this.options as CustomSimplePeerOptions
      const { requestTimeoutMS } = options
      const nonce = nanoid()
      const promise = new Promise<{ type: string, videoPaused: boolean, audioPaused: boolean }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new RequestTimedOutError('get-stream-info', peer.peerID)), requestTimeoutMS)
        const self = this
        const onData = (data: string | Buffer) => {
          try {
            const json = JSON.parse(data.toString())
            if (json.action === 'stream-info' && json.nonce === nonce) {
              clearTimeout(timeout)
              peer.off('data', onData)
              resolve(json)
            }
          } catch (e) {
            self.emit('error', new BadDataError('', peer.peerID, data.toString()))
          }
        }
        peer.on('data', onData)
      })
      peer.send(JSON.stringify({
        action: 'get-stream-info',
        nonce,
        streamID: stream.id
      }))
      const json = await promise
      const { type, videoPaused, audioPaused } = json
      const existingInfo = this._getStreamInfo({ peer, type }, this.remoteStreamInfo)
      if (existingInfo) {
        existingInfo.forEach(entry => {
          const { stream: { id: streamID } } = entry
          if (streamID !== stream.id) {
            delete this.remoteStreamInfo[streamID]
          }
        })
      }
      this.remoteStreamInfo[stream.id] = { peer, type, stream, videoPaused, audioPaused }
      return json
    })
    return info
  }

  /**
   * Send a stream to all peers
   */
  async sendStream (newStream: MediaStream | null, oldStream: MediaStream | null, type: string): Promise<void> {
    if (this._signalClient) {
      await this.lock.acquire(['peers', 'sendStream'], async () => {
        for (const peer of Object.values(this.peers)) {
          await this._sendStreamToPeer(peer, newStream, oldStream, type)
        }
      })
    }
    if (newStream) {
      this.streams.push(newStream)
      const audioTrack = newStream.getAudioTracks()[0]
      const newStreamData: StreamInfo = {
        type,
        stream: newStream
      }
      if (audioTrack) {
        const volumeMeter = new VolumeMeter(newStream, this.options!.volumeMeter)
        const volumeInterval = setInterval(async () => {
          const volume = await volumeMeter.getVolume()
          for (const peer of Object.values(this.peers)) {
            const clonedStream = peer.streamMap.get(newStream)
            if (!clonedStream) {
              continue
            }
            peer.send(JSON.stringify({
              action: 'volume',
              data: {
                streamID: clonedStream.id,
                volume
              }
            }))
          }
        }, 1000)
        await volumeMeter.start()
        Object.assign(newStreamData, {
          volumeMeter,
          interval: volumeInterval,
          destroy: async () => {
            clearInterval(volumeInterval as any as number)
            await volumeMeter.stop()
          }
        })
      }
      this.streamInfo[newStream.id] = newStreamData
    }
    if (oldStream) {
      const oldStreamIndex = this.streams.indexOf(oldStream)
      if (oldStreamIndex >= 0) {
        this.streams.splice(oldStreamIndex, 1)
      }
      const info = this.streamInfo[oldStream.id]
      if (info && info.destroy) {
        info.destroy()
      }
      delete this.streamInfo[oldStream.id]
    }
  }

  /**
   * Send a stream to a specific peer
   * @private
   */
  async _sendStreamToPeer (peer: Peer, newStream: MediaStream | null, oldStream: MediaStream | null, type: string): Promise<void> {
    if (oldStream) {
      const clonedStream = peer.streamMap.get(oldStream)
      if (clonedStream) {
        delete this.streamInfo[clonedStream.id]
        peer.removeStream(clonedStream)
        peer.streamMap.delete(oldStream)
      }
    }
    if (newStream) {
      const tracks = newStream.getTracks()
      const clonedTracks = [...tracks].map(t => {
        const clone = t.clone()
        clone.enabled = t.enabled
        const stop = t.stop.bind(t)
        t.stop = () => {
          stop()
          clone.stop()
        }
        t.addEventListener('ended', () => { clone.stop() })
        return clone
      })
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
    if (this.volumesEventInterval) {
      clearInterval(this.volumesEventInterval)
    }
    this.streams.forEach(stream => {
      delete this.streamInfo[stream.id]
    }, this)
    this.streams = []
    const promises: Array<Promise<void>> = []
    for (const entry of Object.values(this.streamInfo)) {
      if (entry.destroy) {
        promises.push(entry.destroy())
      }
    }
    await Promise.all(promises)

    this.streamInfo = {}
    if (this._signalClient) {
      this._signalClient.destroy()
      this._signalClient = undefined
    }
  }
}

function wrapSocketForSignalClient (socket: Socket): WrappedSignalSocket {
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

class RequestTimedOutError extends Error {
  constructor (action: string, peerID: string) {
    super(`Request timed out when attempting to contact peer-${peerID}: action=${action}`)
  }
}

export {
  SimplePeer,
  wrapSocketForSignalClient,
  BadDataError,
  RequestTimedOutError
}
