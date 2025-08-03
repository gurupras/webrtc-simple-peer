import { vi } from 'vitest'

class FakePort {
  onmessage: ((e: MessageEvent) => void) | null = null
  postMessage = vi.fn()
}

class FakeAudioWorkletProcessor {
  port: FakePort

  constructor () {
    this.port = new FakePort()
  }
}

// Step 1: Define global stubs
const sampleRate = 48000 // Stub value for sample rate
;(globalThis as any).sampleRate = sampleRate

;(globalThis as any).AudioWorkletProcessor = FakeAudioWorkletProcessor as any
globalThis.registerProcessor = (name, processorCtor) => {
  (globalThis as any)[name] = processorCtor
}
