import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCapture, type CaptureStatus, type PcmPacket } from './capture'

function installAudioMocks(resumeState: 'running' | 'suspended' | 'pending' = 'running', sampleRate = 48000) {
  const events: string[] = []
  const track = { stop: vi.fn(), onended: null as (() => void) | null }
  const stream = {
    getAudioTracks: () => [track],
    getVideoTracks: () => [],
    getTracks: () => [track]
  }
  const getUserMedia = vi.fn().mockResolvedValue(stream)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaStream', class {
    getAudioTracks = stream.getAudioTracks
    getVideoTracks = stream.getVideoTracks
    getTracks = stream.getTracks
  })

  class FakeAudioContext {
    state: AudioContextState = 'suspended'
    sampleRate = sampleRate
    destination = {}
    audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) }
    resume = vi.fn(async () => {
      events.push('resume')
      if (resumeState === 'pending') await new Promise<void>(() => undefined)
      else this.state = resumeState
    })
    close = vi.fn(async () => { this.state = 'closed' })
    createMediaStreamSource = vi.fn(() => ({ connect: (target: unknown) => target }))
    createGain = vi.fn(() => ({ gain: { value: 1 }, connect: (target: unknown) => target }))
  }
  class FakeAudioWorkletNode {
    static latest: FakeAudioWorkletNode
    port: { onmessage: ((event: MessageEvent<Float32Array>) => void) | null } = { onmessage: null }
    connect = vi.fn((target: unknown) => target)
    disconnect = vi.fn()
    constructor() { FakeAudioWorkletNode.latest = this }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
  return { track, stream, events, getUserMedia, FakeAudioWorkletNode }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('audio capture startup', () => {
  it('stops a microphone granted after logout cancels startup', async () => {
    const { track, stream, getUserMedia } = installAudioMocks()
    let grant!: (stream: unknown) => void
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
    const capture = createCapture(vi.fn(), vi.fn())
    const startup = capture.start({ mic: true, system: false })
    const rejection = expect(startup).rejects.toThrow('音频采集已取消')
    await capture.stop()
    grant(stream)
    await rejection
    expect(track.stop).toHaveBeenCalledOnce()
    expect(capture.active).toBe(false)
  })

  it('uses the selected microphone and interviewer input devices', async () => {
    const { getUserMedia } = installAudioMocks()
    const capture = createCapture(vi.fn(), vi.fn())

    await capture.start({ mic: true, system: true, microphoneDeviceId: 'microphone-2', interviewerDeviceId: 'capture-card-1' })

    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: { exact: 'microphone-2' } },
      video: false,
    })
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: { deviceId: { exact: 'capture-card-1' }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    })
    await capture.stop()
  })

  it('stops capture before billing when a required interviewer device fails to start', async () => {
    const { track, stream, getUserMedia } = installAudioMocks()
    getUserMedia.mockResolvedValueOnce(stream).mockRejectedValueOnce(new Error('设备已断开'))
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status))

    await expect(capture.start({ mic: true, system: true, interviewerDeviceId: 'disconnected',
      requireSystemAudio: true })).rejects.toThrow('设备已断开')

    expect(track.stop).toHaveBeenCalledOnce()
    expect(capture.active).toBe(false)
    expect(statuses).toContainEqual({ role: 'interviewer', state: 'error', message: '设备已断开' })
  })

  it('keeps the microphone for local practice when interviewer capture is optional', async () => {
    const { stream, getUserMedia } = installAudioMocks()
    getUserMedia.mockResolvedValueOnce(stream).mockRejectedValueOnce(new Error('设备已断开'))
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status))

    await capture.start({ mic: true, system: true, interviewerDeviceId: 'disconnected' })

    expect(capture.active).toBe(true)
    expect(statuses).toContainEqual({ role: 'interviewer', state: 'error', message: '设备已断开' })
    await capture.stop()
  })

  it('reports a device ending during capture separately from transcription errors', async () => {
    const { track } = installAudioMocks()
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status))
    await capture.start({ mic: true, system: false })

    track.onended?.()

    expect(statuses).toContainEqual({ role: 'self', state: 'device-ended', message: '麦克风已断开' })
    await capture.stop()
  })

  it('starts the AudioContext before reporting the microphone ready', async () => {
    const { events } = installAudioMocks()
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => {
      events.push(status.state)
      statuses.push(status)
    })

    await capture.start({ mic: true, system: false })

    expect(statuses).toEqual([{ role: 'self', state: 'ready' }])
    expect(events).toEqual(['resume', 'ready'])
    await capture.stop()
  })

  it('reports an audio processing failure instead of a false ready state', async () => {
    const { track } = installAudioMocks('suspended')
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status))

    await expect(capture.start({ mic: true, system: false })).rejects.toThrow('麦克风音频处理未启动')

    expect(statuses).toEqual([])
    expect(track.stop).toHaveBeenCalledOnce()
    expect(capture.active).toBe(false)
  })

  it('times out when the AudioContext cannot resume', async () => {
    vi.useFakeTimers()
    const { track } = installAudioMocks('pending')
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status))
    const start = capture.start({ mic: true, system: false })
    const failure = expect(start).rejects.toThrow('麦克风音频处理启动超时')

    await vi.advanceTimersByTimeAsync(5000)

    await failure
    expect(statuses).toEqual([])
    expect(track.stop).toHaveBeenCalledOnce()
  })

  it('reports filtered silent audio without sending it to ASR', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks()
    const statuses: CaptureStatus[] = []
    const onChunk = vi.fn()
    const capture = createCapture(onChunk, status => statuses.push(status))
    await capture.start({ mic: true, system: false })

    for (let i = 0; i < 200; i++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960) } as MessageEvent<Float32Array>)
    }

    expect(statuses).toContainEqual({ role: 'self', state: 'silent' })
    expect(onChunk).not.toHaveBeenCalled()
    await capture.stop()
  })

  it('settles billing after capture stops and before slow transcription finishes', async () => {
    const { FakeAudioWorkletNode, track } = installAudioMocks()
    let finishTranscription!: () => void
    const slowTranscription = new Promise<void>(resolve => { finishTranscription = resolve })
    const transcription = vi.fn(() => slowTranscription)
    const settle = vi.fn(async () => undefined)
    const capture = createCapture(transcription, vi.fn())
    await capture.start({ mic: true, system: false })
    for (let index = 0; index < 50; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: Float32Array.from({ length: 960 }, () => 0.1) } as MessageEvent<Float32Array>)
    }
    const stopped = capture.stop(settle)
    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(track.stop).toHaveBeenCalledOnce()
    expect(transcription).toHaveBeenCalledOnce()
    let completed = false
    void stopped.then(() => { completed = true })
    expect(completed).toBe(false)
    finishTranscription()
    await stopped
    expect(completed).toBe(true)
  })

  it('sends continuous PCM packets while keeping the batch silence filter', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks()
    const onChunk = vi.fn()
    const packets: PcmPacket[] = []
    const capture = createCapture(onChunk, vi.fn(), undefined, packet => { packets.push(packet) })
    await capture.start({ mic: true, system: false })

    for (let index = 0; index < 8; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960) } as MessageEvent<Float32Array>)
    }
    await capture.stop()

    expect(onChunk).not.toHaveBeenCalled()
    expect(packets.map(packet => ({ role: packet.role, sequence: packet.sequence, sampleRate: packet.sampleRate }))).toEqual([
      { role: 'self', sequence: 0, sampleRate: 16000 },
      { role: 'self', sequence: 1, sampleRate: 16000 }
    ])
    expect(packets.every(packet => atob(packet.bytesBase64).length === 3200)).toBe(true)
  })

  it('resumes PCM and buffered WAV on the same timeline after a pause', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks()
    const onChunk = vi.fn()
    const packets: PcmPacket[] = []
    const capture = createCapture(onChunk, vi.fn(), undefined, packet => { packets.push(packet) })
    await capture.start({ mic: true, system: false, startOffsetMs: 41_500 })
    for (let index = 0; index < 10; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960).fill(0.1) } as MessageEvent<Float32Array>)
    }
    await capture.stop()

    expect(packets.map(packet => [packet.sequence, packet.startMs, packet.endMs])).toEqual([
      [0, 41_500, 41_600], [1, 41_600, 41_700],
    ])
    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({ startMs: 41_500, endMs: 41_700 }))
  })

  it('stops every input before settlement and drains the final WebM write before returning', async () => {
    const { track } = installAudioMocks()
    const order: string[] = []
    let finishWrite!: () => void
    const write = new Promise<void>(resolve => { finishWrite = resolve })
    vi.stubGlobal('MediaRecorder', class extends EventTarget {
      static isTypeSupported = () => true
      state = 'inactive'
      ondataavailable: ((event: BlobEvent) => void) | null = null
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['end']) } as BlobEvent)
          this.dispatchEvent(new Event('stop'))
        })
      }
    })
    const capture = createCapture(vi.fn(), vi.fn(), async ({ role }) => {
      await write
      order.push(role)
    })
    await capture.start({ mic: true, system: true, interviewerDeviceId: 'virtual' })
    const stopped = capture.stop(async () => {
      expect(track.stop).toHaveBeenCalledTimes(2)
      order.push('settled')
    }).then(() => order.push('finished'))
    await Promise.resolve()
    expect(order).toEqual(['settled'])
    finishWrite()
    await stopped
    expect(order).toEqual(['settled', 'self', 'interviewer', 'finished'])
  })

  it('falls back when the device does not provide the required realtime sample rate', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks('running', 44100)
    const statuses: CaptureStatus[] = []
    const onPacket = vi.fn()
    const capture = createCapture(vi.fn(), status => statuses.push(status), undefined, onPacket)
    await capture.start({ mic: true, system: false })
    for (let index = 0; index < 5; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960) } as MessageEvent<Float32Array>)
    }
    await capture.stop()
    expect(statuses).toContainEqual({
      role: 'self', state: 'realtime-error',
      message: 'Realtime audio requires a 48 kHz device; this device uses 44100 Hz'
    })
    expect(onPacket).not.toHaveBeenCalled()
  })

  it('reports realtime packet overflow once so the caller can fall back', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks()
    const statuses: CaptureStatus[] = []
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const onPacket = vi.fn(() => blocked)
    const capture = createCapture(vi.fn(), status => statuses.push(status), undefined, onPacket)
    await capture.start({ mic: true, system: false })

    for (let index = 0; index < 210; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960) } as MessageEvent<Float32Array>)
    }
    expect(statuses.filter(status => status.state === 'realtime-overflow')).toEqual([
      { role: 'self', state: 'realtime-overflow', message: '实时语音服务处理较慢，音频包已丢弃' }
    ])
    await Promise.resolve()
    expect(onPacket).toHaveBeenCalledTimes(40)

    release()
    await capture.stop()
  })

  it('reports a rejected realtime send separately from a batch transcription failure', async () => {
    const { FakeAudioWorkletNode } = installAudioMocks()
    const statuses: CaptureStatus[] = []
    const capture = createCapture(vi.fn(), status => statuses.push(status), undefined,
      () => Promise.reject(new Error('实时连接已断开')))
    await capture.start({ mic: true, system: false })

    for (let index = 0; index < 5; index++) {
      FakeAudioWorkletNode.latest.port.onmessage?.({ data: new Float32Array(960) } as MessageEvent<Float32Array>)
    }
    await capture.stop()

    expect(statuses).toContainEqual({ role: 'self', state: 'realtime-error', message: '实时连接已断开' })
  })
})
