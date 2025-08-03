import { describe, test, expect, vi, beforeEach } from 'vitest'
import './volume-meter-module-globals.js'
import '../src/frontend/volume-meter-module.js'

// Step 3: Write tests
describe('volume-meter processor', () => {
  let processorInstance: any

  beforeEach(() => {
    const ProcessorCtor = (globalThis as any)['volume-meter']
    processorInstance = new ProcessorCtor()
    vi.clearAllMocks()
  })

  test('calculates volume and calls postMessage', () => {
    // Create a fake input with known samples
    const samples = new Float32Array([0.1, 0.2, 0.3, 0.4])
    const inputs = [[samples]]
    const outputs: Float32Array[][] = []
    const parameters = {}

    // Force nextUpdateFrame to 0 to trigger postMessage
    processorInstance._nextUpdateFrame = 0

    processorInstance.process(inputs, outputs, parameters)

    const expectedRMS = Math.sqrt((0.1 ** 2 + 0.2 ** 2 + 0.3 ** 2 + 0.4 ** 2) / 4)
    const lastCall = vi.mocked(processorInstance.port.postMessage).mock.calls[0][0]
    expect(lastCall.volume).toBeWithin(expectedRMS, expectedRMS + 0.00001)
  })

  test('updates _updateIntervalInMS via port.onmessage', () => {
    const event = { data: { updateIntervalInMS: 100 } }
    processorInstance.port.onmessage(event)
    expect(processorInstance._updateIntervalInMS).toBe(100)
  })

  test('applies smoothing correctly', () => {
    // First batch of samples
    const samples1 = new Float32Array([0.5, 0.5])
    processorInstance._nextUpdateFrame = 0
    processorInstance.process([[samples1]], [], {})

    const firstVolume = Math.sqrt((0.5 ** 2 + 0.5 ** 2) / 2)

    // Second batch of samples with zero
    const samples2 = new Float32Array([0, 0])
    processorInstance._nextUpdateFrame = 0
    processorInstance.process([[samples2]], [], {})

    const secondVolume = Math.max(0, firstVolume * 0.8)
    expect(processorInstance.port.postMessage).toHaveBeenLastCalledWith({ volume: secondVolume })
  })
})
