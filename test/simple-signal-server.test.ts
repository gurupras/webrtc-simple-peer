import Emittery from 'emittery'
import SimpleSignalServer from '../src/backend/simple-signal-server.js'
import { nanoid } from 'nanoid'
import { testForEvent } from '@gurupras/test-helpers'
import { describe, test, beforeEach, expect, vi } from 'vitest'

const dummyFn = () => {}

interface MockSocket extends Emittery {
  id: string;
}

interface MockRequest {
  socket: MockSocket;
  forward: ReturnType<typeof vi.fn>;
  discover: ReturnType<typeof vi.fn>;
}

const createMockRequest = (selfID?: string): MockRequest => {
  const socket = new Emittery() as MockSocket
  socket.id = selfID || nanoid()

  const result: MockRequest = {
    socket,
    forward: vi.fn(),
    discover: vi.fn().mockImplementation(() => result.socket.emit('discover'))
  }
  return result
}

let mockSignalServer: Emittery

class Mock {
  constructor () {
    return mockSignalServer
  }
}

beforeEach(() => {
  mockSignalServer = new Emittery()
})

describe('SimpleSignalServer', () => {
  describe('Constructor', () => {
    const badArgs = [undefined, null, '', 'string', 5]
    test.each(badArgs)('Throws error on bad getPeersOfSocket (%p)', async (arg: any) => {
      expect(() => new SimpleSignalServer({ getPeersOfSocket: arg })).toThrow()
    })
    test('Passes when getPeersOfSocket is a function', async () => {
      expect(() => new SimpleSignalServer({ getPeersOfSocket: dummyFn })).not.toThrow()
    })

    // getPeerIDFromSocket will pass if undefined. So skip undefined
    test.each(badArgs.slice(1))('Throws error on bad getPeerIDFromSocket (%p)', async (arg: any) => {
      expect(() => new SimpleSignalServer({ getPeersOfSocket: dummyFn, getPeerIDFromSocket: arg })).toThrow()
    })
    test('Passes when getPeerIDFromSocket is a function', async () => {
      expect(() => new SimpleSignalServer({ getPeersOfSocket: dummyFn, getPeerIDFromSocket: dummyFn })).not.toThrow()
    })

    test('Has inbuilt socket-id logic', async () => {
      const request = createMockRequest()
      const server = new SimpleSignalServer({ getPeersOfSocket: vi.fn().mockReturnValue(request.socket.id) })
      await expect(server.getPeerIDFromSocket(request.socket)).resolves.toEqual(request.socket.id)
    })
  })

  describe('initialize', () => {
    let server: SimpleSignalServer
    let peers: string[]
    let allPeers: string[]
    let selfID: string
    beforeEach(() => {
      peers = [...Array(5)].map(x => nanoid())
      selfID = nanoid()
      allPeers = [...peers, selfID]
      server = new SimpleSignalServer({
        getPeerIDFromSocket: vi.fn().mockImplementation(async () => selfID),
        getPeersOfSocket: vi.fn().mockImplementation(async () => {
          return peers
        })
      }, Mock as any) // Cast Mock to any because it's a mock class
      server.initialize()
    })

    describe('Event: discover', () => {
      test('Discovers peers of socket', async () => {
        const request = createMockRequest(selfID)
        expect(() => mockSignalServer.emit('discover', request)).not.toThrow()
        await testForEvent(request.socket, 'discover')
        expect(server.getPeerIDFromSocket).toHaveBeenCalledWith(request.socket)
        expect(server.getPeersOfSocket).toHaveBeenCalledWith(request.socket)
        expect(request.discover).toHaveBeenCalledWith(peers)
      })
    })
    describe('Event: disconnect', () => {
      test('Does not throw', async () => {
        await expect(mockSignalServer.emitSerial('disconnect')).toResolve()
      })
    })
    describe('Event: request', () => {
      let request: MockRequest
      beforeEach(() => {
        request = createMockRequest()
      })
      test('Does not throw', async () => {
        await expect(mockSignalServer.emitSerial('request', request)).toResolve()
      })
      test('Forwards incoming requests', async () => {
        await expect(mockSignalServer.emitSerial('request', request)).toResolve()
        expect(request.forward).toHaveBeenCalled()
      })
    })
  })
})
