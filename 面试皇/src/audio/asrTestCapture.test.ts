import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startAsrTestCapture } from './asrTestCapture'

class FakeAudioNode {
  connect(target: unknown) { return target }
  disconnect = vi.fn()
}

class FakeWorkletNode extends FakeAudioNode {
  port: { onmessage: ((event: MessageEvent<Float32Array>) => void) | null } = { onmessage: null }
}

class FakeAudioContext {
  sampleRate = 48000
  state = 'running'
  destination = {}
  audioWorklet = { addModule: vi.fn(async () => undefined) }
  source = new FakeAudioNode()
  gain = Object.assign(new FakeAudioNode(), { gain: { value: 1 } })
  createMediaStreamSource = vi.fn(() => this.source)
  createGain = vi.fn(() => this.gain)
  resume = vi.fn(async () => undefined)
  close = vi.fn(async () => { this.state = 'closed' })
}

let worklet: FakeWorkletNode
let context: FakeAudioContext
let stopTrack: ReturnType<typeof vi.fn>
let getUserMedia: ReturnType<typeof vi.fn>

beforeEach(() => {
  worklet = new FakeWorkletNode()
  context = new FakeAudioContext()
  stopTrack = vi.fn()
  getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('AudioContext', class { constructor() { return context } })
  vi.stubGlobal('AudioWorkletNode', class { constructor() { return worklet } })
})

afterEach(() => vi.unstubAllGlobals())

it('tests the selected microphone device', async () => {
  const recorder = await startAsrTestCapture(undefined, 'external-mic')
  expect(getUserMedia).toHaveBeenCalledWith({
    audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: 'external-mic' } },
    video: false,
  })
  await recorder.cancel()
})

it('encodes captured PCM as WAV and releases the microphone on stop', async () => {
  const recorder = await startAsrTestCapture()
  worklet.port.onmessage?.({ data: new Float32Array(48000).fill(0.25) } as MessageEvent<Float32Array>)
  const wav = Buffer.from(await recorder.stop(), 'base64')

  expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
  expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
  expect(wav.readUInt32LE(24)).toBe(48000)
  expect(wav.readUInt32LE(40)).toBe(96000)
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
  expect(worklet.port.onmessage).toBeNull()
})

it('stops a late microphone stream after the request is canceled', async () => {
  let resolveStream!: (stream: MediaStream) => void
  getUserMedia.mockImplementation(() => new Promise<MediaStream>((resolve) => { resolveStream = resolve }))
  const controller = new AbortController()
  const request = startAsrTestCapture(controller.signal)
  controller.abort()
  resolveStream({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream)

  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.audioWorklet.addModule).not.toHaveBeenCalled()
})

it('releases active recording resources only once on repeated cancel', async () => {
  const recorder = await startAsrTestCapture()
  await recorder.cancel()
  await recorder.cancel()
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
})

it('reports silent microphone input before sending it to transcription', async () => {
  const recorder = await startAsrTestCapture()
  worklet.port.onmessage?.({ data: new Float32Array(48000) } as MessageEvent<Float32Array>)
  await expect(recorder.stop()).rejects.toThrow('麦克风音量过低')
  expect(stopTrack).toHaveBeenCalledTimes(1)
})

it('releases the microphone when the audio context stays suspended', async () => {
  context.state = 'suspended'
  await expect(startAsrTestCapture()).rejects.toThrow('麦克风音频设备未能启动')
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
})

it('cancels a pending audio context startup and releases the microphone', async () => {
  context.resume.mockImplementation(() => new Promise<undefined>(() => undefined))
  const controller = new AbortController()
  const request = startAsrTestCapture(controller.signal)
  await vi.waitFor(() => expect(context.resume).toHaveBeenCalledOnce())
  controller.abort()

  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
})

it('stops the microphone even when an audio node cannot disconnect', async () => {
  const recorder = await startAsrTestCapture()
  context.source.disconnect.mockImplementation(() => { throw new Error('disconnect failed') })
  await expect(recorder.cancel()).rejects.toThrow('disconnect failed')
  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
})
