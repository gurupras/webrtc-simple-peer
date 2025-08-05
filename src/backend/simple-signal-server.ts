import { SimpleSignalServer as SignalServer } from '@gurupras/simple-signal-server'
// @ts-ignore
import debugLogger from 'debug-logger'
// @ts-ignore
import { Socket } from 'socket.io'

export class SimpleSignalServer {
  private getPeersOfSocket: (socket: Socket) => Promise<any[]>
  private getPeerIDFromSocket: (socket: Socket) => Promise<string>
  private log: typeof console
  private SignalServerImpl: typeof SignalServer
  private _signalServer?: SignalServer

  constructor (options: {
    getPeersOfSocket: (socket: Socket) => Promise<any[]>;
    getPeerIDFromSocket?: (socket: Socket) => Promise<string>;
    log?: ReturnType<typeof debugLogger>;
  }, SignalServerImpl = SignalServer) {
    const { getPeersOfSocket, getPeerIDFromSocket = (socket: Socket) => Promise.resolve(socket.id), log = debugLogger('simple-signal-server') } = options
    if (!getPeersOfSocket || typeof getPeersOfSocket !== 'function') {
      throw new Error('Required argument getPeersOfSocket not provided.')
    }
    if (!getPeerIDFromSocket || typeof getPeerIDFromSocket !== 'function') {
      throw new Error('Must provide a way to get peer-id from socket')
    }

    this.getPeersOfSocket = getPeersOfSocket
    this.getPeerIDFromSocket = getPeerIDFromSocket
    this.log = log as any
    this.SignalServerImpl = SignalServerImpl
  }

  async initialize (io: any) {
    const { SignalServerImpl } = this
    const signalServer = this._signalServer = new SignalServerImpl(io)
    signalServer.on('discover', async (request: any) => {
      const { log, getPeersOfSocket, getPeerIDFromSocket } = this
      const { socket } = request
      const peerID = await getPeerIDFromSocket(socket)
      const peers = await getPeersOfSocket(socket)
      log.info(`Sending discovery to: ${peerID} with peers=${JSON.stringify(peers)}`)
      request.discover(peers)
    })
    signalServer.on('disconnect', () => {
    })
    signalServer.on('request', (request: any) => request.forward())
  }

  get signalServer () {
    if (!this._signalServer) {
      throw new Error('signalServer is uninitialized. Was initialize() called?')
    }
    return this._signalServer
  }
}

export default SimpleSignalServer
