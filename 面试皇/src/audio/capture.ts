import { PcmPacketizer, type PcmPacket } from './pcmPacket'

export type { PcmPacket } from './pcmPacket'

export type AudioRole = 'self' | 'interviewer'

export interface AudioChunk {
  role: AudioRole
  wavBase64: string
  startMs: number
  endMs: number
}

export interface RecordingChunk {
  role: AudioRole
  bytesBase64: string
}

export interface CaptureStatus {
  role: AudioRole
  state: 'ready' | 'stopped' | 'error' | 'device-ended' | 'recording-error' | 'skipped' | 'silent' | 'realtime-overflow' | 'realtime-error'
  message?: string
}

interface Channel {
  role: AudioRole
  stream: MediaStream
  context: AudioContext
  node: AudioWorkletNode
  recorder?: MediaRecorder
  frames: Float32Array[]
  frameCount: number
  startMs: number
  pending: number
  stopped: boolean
  packetizer?: PcmPacketizer
  packetErrorReported: boolean
  packetOverflowReported: boolean
}

const FRAMES_PER_CHUNK = 200
const SAMPLES_PER_FRAME = 960
const MAX_PENDING_TRANSCRIPTS = 8
const AUDIO_CONTEXT_START_TIMEOUT_MS = 5000
const MAX_PENDING_REALTIME_PACKETS = 40

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

function encodeWav(frames: Float32Array[], sampleRate: number): Uint8Array {
  const samples = frames.reduce((size, frame) => size + frame.length, 0)
  const buffer = new ArrayBuffer(44 + samples * 2)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  const write = (offset: number, word: string): void => {
    for (let i = 0; i < word.length; i++) bytes[offset + i] = word.charCodeAt(i)
  }
  write(0, 'RIFF')
  view.setUint32(4, buffer.byteLength - 8, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, samples * 2, true)
  let cursor = 44
  for (const frame of frames) {
    for (const sample of frame) {
      const clamped = Math.max(-1, Math.min(1, sample))
      view.setInt16(cursor, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
      cursor += 2
    }
  }
  return bytes
}

export function createCapture(
  onChunk: (chunk: AudioChunk) => void | Promise<void>,
  onStatus: (status: CaptureStatus) => void,
  onRecordingChunk?: (chunk: RecordingChunk) => void | Promise<void>,
  onPcmPacket?: (packet: PcmPacket) => void | Promise<void>
) {
  const channels: Channel[] = []
  let active = false
  let stopping = false
  let generation = 0
  let starting = false
  const pendingStreams = new Set<MediaStream>()
  const recordWrites: Promise<void>[] = []
  const transcriptWrites = new Set<Promise<void>>()
  const packetWrites = new Set<Promise<void>>()
  const recordingErrors: Error[] = []
  let captureOrigin: number | null = null
  let startOffsetMs = 0

  const dispatchPacket = (channel: Channel, packet: PcmPacket) => {
    if (!onPcmPacket) return
    if (packetWrites.size >= MAX_PENDING_REALTIME_PACKETS) {
      if (!channel.packetOverflowReported) {
        channel.packetOverflowReported = true
        onStatus({ role: channel.role, state: 'realtime-overflow', message: '实时语音服务处理较慢，音频包已丢弃' })
      }
      return
    }
    const write = Promise.resolve().then(() => onPcmPacket(packet))
      .then(() => { channel.packetErrorReported = false })
      .catch((error: unknown) => {
        if (!channel.packetErrorReported) {
          channel.packetErrorReported = true
          onStatus({ role: channel.role, state: 'realtime-error', message: error instanceof Error ? error.message : String(error) })
        }
      })
      .finally(() => packetWrites.delete(write))
    packetWrites.add(write)
  }

  const dispatchFrames = (channel: Channel, frames: Float32Array[], allowShort = false) => {
    if (!frames.length || (!allowShort && frames.length < 50)) return
    const durationMs = frames.length * SAMPLES_PER_FRAME / channel.context.sampleRate * 1000
    const startMs = channel.startMs
    channel.startMs += durationMs
    const meanSquare = frames.reduce((total, frame) => {
      for (const sample of frame) total += sample * sample
      return total
    }, 0) / (frames.length * SAMPLES_PER_FRAME)
    if (Math.sqrt(meanSquare) < 0.003) {
      onStatus({ role: channel.role, state: 'silent' })
      return
    }
    if (channel.pending >= MAX_PENDING_TRANSCRIPTS) {
      onStatus({ role: channel.role, state: 'skipped', message: '转写服务处理较慢，已跳过一个音频片段' })
      return
    }
    channel.pending++
    const wavBase64 = toBase64(encodeWav(frames, channel.context.sampleRate))
    const write = Promise.resolve().then(() => onChunk({ role: channel.role, wavBase64, startMs, endMs: channel.startMs }))
      .catch((error: unknown) => {
        onStatus({ role: channel.role, state: 'error', message: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => {
        channel.pending--
        transcriptWrites.delete(write)
      })
    transcriptWrites.add(write)
  }

  const addChannel = async (role: AudioRole, stream: MediaStream, expectedGeneration: number) => {
    const assertActive = () => {
      if (!active || generation !== expectedGeneration) throw new Error('音频采集已取消')
    }
    pendingStreams.add(stream)
    const audioTrack = stream.getAudioTracks()[0]
    if (!audioTrack) throw new Error(role === 'self' ? '没有可用的麦克风' : '系统声音采集不可用')
    let context: AudioContext | null = null
    try {
      assertActive()
      context = new AudioContext({ sampleRate: 48000 })
      await context.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url))
      assertActive()
      const source = context.createMediaStreamSource(new MediaStream([audioTrack]))
      const node = new AudioWorkletNode(context, 'pcm-slicer')
      const mute = context.createGain()
      mute.gain.value = 0
      source.connect(node).connect(mute).connect(context.destination)
      const channel: Channel = {
        role, stream, context, node, frames: [], frameCount: 0,
        startMs: 0, pending: 0, stopped: false,
        packetErrorReported: false, packetOverflowReported: false
      }
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (channel.stopped || !active || generation !== expectedGeneration) return
        if (channel.packetizer) {
          const packet = channel.packetizer.push(event.data)
          if (packet) dispatchPacket(channel, packet)
        }
        channel.frames.push(event.data)
        channel.frameCount++
        if (channel.frameCount >= FRAMES_PER_CHUNK) {
          const frames = channel.frames
          channel.frames = []
          channel.frameCount = 0
          dispatchFrames(channel, frames)
        }
      }
      audioTrack.onended = () => {
        if (!stopping) onStatus({ role, state: 'device-ended', message: role === 'self' ? '麦克风已断开' : '系统声音采集已停止' })
      }
      let startTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          context.resume(),
          new Promise<never>((_, reject) => {
            startTimer = setTimeout(() => reject(new Error(`${role === 'self' ? '麦克风' : '系统声音'}音频处理启动超时，请检查音频设备`)), AUDIO_CONTEXT_START_TIMEOUT_MS)
          })
        ])
      } finally {
        if (startTimer) clearTimeout(startTimer)
      }
      assertActive()
      if (context.state !== 'running') {
        throw new Error(role === 'self' ? '麦克风音频处理未启动，请检查输入设备' : '系统声音处理未启动，请检查输出设备')
      }
      // Keep the batch and realtime clocks on the same active-time axis. Device
      // permission prompts before the first channel is ready are not audio.
      const now = performance.now()
      captureOrigin ??= now
      channel.startMs = startOffsetMs + Math.max(0, now - captureOrigin)
      if (onPcmPacket && context.sampleRate === 48000) {
        channel.packetizer = new PcmPacketizer(role, channel.startMs)
      }
      if (onRecordingChunk) {
        if (typeof MediaRecorder === 'undefined') throw new Error('此设备不支持录音')
        const mimeType = ['audio/webm;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type))
        if (!mimeType) throw new Error('此设备不支持 WebM 录音')
        const recorder = new MediaRecorder(new MediaStream([audioTrack]), { mimeType })
        let recordingTail = Promise.resolve()
        recorder.onerror = () => {
          const error = new Error(`${role === 'self' ? '麦克风' : '系统声音'}录音中断`)
          recordingErrors.push(error)
          onStatus({ role, state: 'recording-error', message: error.message })
        }
        recorder.ondataavailable = (event: BlobEvent) => {
          if (!event.data.size) return
          const blob = event.data
          const write = recordingTail
            .then(() => blob.arrayBuffer())
            .then(buffer => onRecordingChunk({ role, bytesBase64: toBase64(new Uint8Array(buffer)) }))
            .then(() => undefined)
            .catch((error: unknown) => {
              const failure = new Error(`录音保存失败：${error instanceof Error ? error.message : String(error)}`)
              recordingErrors.push(failure)
              onStatus({ role, state: 'recording-error', message: failure.message })
            })
          recordingTail = write
          recordWrites.push(write)
        }
        recorder.start(5000)
        channel.recorder = recorder
      }
      channels.push(channel)
      onStatus({ role, state: 'ready' })
      if (onPcmPacket && context.sampleRate !== 48000) {
        onStatus({
          role, state: 'realtime-error',
          message: 'Realtime audio requires a 48 kHz device; this device uses ' + context.sampleRate + ' Hz'
        })
      }
    } catch (error) {
      stream.getTracks().forEach(track => track.stop())
      if (context && context.state !== 'closed') await context.close()
      throw error
    } finally {
      pendingStreams.delete(stream)
    }
  }

  return {
    async start(options: { mic: boolean; system: boolean; microphoneDeviceId?: string; interviewerDeviceId?: string;
      requireSystemAudio?: boolean; startOffsetMs?: number }): Promise<void> {
      if (active || starting) return
      starting = true
      active = true
      const expectedGeneration = ++generation
      stopping = false
      captureOrigin = null
      startOffsetMs = options.startOffsetMs ?? 0
      try {
        if (options.mic) {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(options.microphoneDeviceId ? { deviceId: { exact: options.microphoneDeviceId } } : {}) }, video: false })
          await addChannel('self', stream, expectedGeneration)
        }
        if (options.system) {
          try {
            const stream = options.interviewerDeviceId
              ? await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: options.interviewerDeviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false })
              : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
            if (!stream.getAudioTracks().length) {
              stream.getTracks().forEach(track => track.stop())
              throw new Error(options.interviewerDeviceId ? '所选对方声音设备没有音频输入' : '没有获取到系统声音，请检查 Windows 输出设备是否为共享模式')
            }
            stream.getVideoTracks().forEach(track => track.stop())
            await addChannel('interviewer', stream, expectedGeneration)
          } catch (error) {
            if (!active || generation !== expectedGeneration) throw error
            onStatus({ role: 'interviewer', state: 'error', message: error instanceof Error ? error.message : String(error) })
            if (options.requireSystemAudio) throw error
          }
        }
        if (!active || generation !== expectedGeneration) throw new Error('音频采集已取消')
        if (!channels.length) throw new Error('没有可用的音频声道')
      } catch (error) {
        await this.stop()
        throw error
      } finally {
        starting = false
      }
    },

    async stop(onCaptureStopped?: () => Promise<void>): Promise<void> {
      if (!active) return
      stopping = true
      active = false
      generation++
      for (const stream of pendingStreams) stream.getTracks().forEach(track => track.stop())
      const recorderStops: Promise<void>[] = []
      for (const channel of channels) {
        channel.stopped = true
        const finalPacket = channel.packetizer?.flush()
        if (finalPacket) dispatchPacket(channel, finalPacket)
        if (channel.frames.length) dispatchFrames(channel, channel.frames, true)
        channel.frames = []
        if (channel.recorder && channel.recorder.state !== 'inactive') {
          recorderStops.push(new Promise<void>(resolve => {
            channel.recorder!.addEventListener('stop', () => resolve(), { once: true })
            try { channel.recorder!.stop() }
            catch (error) {
              recordingErrors.push(error instanceof Error ? error : new Error(String(error)))
              resolve()
            }
          }))
        }
        channel.stream.getTracks().forEach(track => track.stop())
        channel.node.disconnect()
        recorderStops.push(channel.context.close().catch(error => {
          recordingErrors.push(error instanceof Error ? error : new Error(String(error)))
        }))
        onStatus({ role: channel.role, state: 'stopped' })
      }
      let stopError: unknown = null
      try { await onCaptureStopped?.() } catch (error) { stopError = error }
      await Promise.all(recorderStops)
      await Promise.all(recordWrites)
      await Promise.all(transcriptWrites)
      await Promise.all(packetWrites)
      channels.length = 0
      if (stopError) throw stopError
      if (recordingErrors.length) throw recordingErrors[0]
    },
    get active() { return active }
  }
}
