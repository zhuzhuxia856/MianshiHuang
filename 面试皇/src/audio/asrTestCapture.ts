export interface AsrTestRecorder {
  stop(): Promise<string>
  cancel(): Promise<void>
}

export class AudioSampleError extends Error {}

function encodeWav(frames: Float32Array[], sampleRate: number): string {
  const sampleCount = frames.reduce((total, frame) => total + frame.length, 0)
  if (sampleCount < sampleRate) throw new AudioSampleError('没有采集到足够的麦克风音频，请至少说话 1 秒后再停止')
  let power = 0
  for (const frame of frames) {
    for (const sample of frame) power += sample * sample
  }
  if (Math.sqrt(power / sampleCount) < 0.003) {
    throw new AudioSampleError('麦克风音量过低或没有声音，请检查输入设备和系统音量')
  }
  const buffer = new ArrayBuffer(44 + sampleCount * 2)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  const write = (offset: number, word: string) => {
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
  view.setUint32(40, sampleCount * 2, true)
  let offset = 44
  for (const frame of frames) {
    for (const sample of frame) {
      const clamped = Math.max(-1, Math.min(1, sample))
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
      offset += 2
    }
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export async function startAsrTestCapture(signal?: AbortSignal, microphoneDeviceId = ''): Promise<AsrTestRecorder> {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') {
    throw new Error('此设备不支持麦克风录音')
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, ...(microphoneDeviceId ? { deviceId: { exact: microphoneDeviceId } } : {}) },
    video: false
  })
  let context: AudioContext | undefined
  try {
    if (signal?.aborted) throw new DOMException('录音已取消', 'AbortError')
    const audioContext = new AudioContext({ sampleRate: 48000 })
    context = audioContext
    await audioContext.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url))
    if (signal?.aborted) throw new DOMException('录音已取消', 'AbortError')
    const source = audioContext.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(audioContext, 'pcm-slicer')
    const mute = audioContext.createGain()
    mute.gain.value = 0
    source.connect(node).connect(mute).connect(audioContext.destination)
    let startTimer: ReturnType<typeof setTimeout> | undefined
    let abortStart: ((reason: DOMException) => void) | undefined
    const onAbort = () => { abortStart?.(new DOMException('录音已取消', 'AbortError')) }
    try {
      await Promise.race([
        audioContext.resume(),
        new Promise<never>((_, reject) => {
          abortStart = reject
          startTimer = setTimeout(() => reject(new Error('麦克风音频设备启动超时，请检查系统录音权限和输入设备')), 5000)
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted) onAbort()
        })
      ])
    } finally {
      if (startTimer) clearTimeout(startTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) throw new DOMException('录音已取消', 'AbortError')
    if (audioContext.state !== 'running') throw new Error('麦克风音频设备未能启动，请检查系统录音权限和输入设备')

    const frames: Float32Array[] = []
    node.port.onmessage = (event: MessageEvent<Float32Array>) => frames.push(event.data)
    let stopped = false
    const sampleRate = audioContext.sampleRate
    const close = async () => {
      if (stopped) return
      stopped = true
      node.port.onmessage = null
      stream.getTracks().forEach(track => track.stop())
      try {
        source.disconnect()
        node.disconnect()
        mute.disconnect()
      } finally {
        if (audioContext.state !== 'closed') await audioContext.close()
      }
    }
    return {
      async stop() {
        await close()
        return encodeWav(frames, sampleRate)
      },
      cancel: close
    }
  } catch (error) {
    stream.getTracks().forEach(track => track.stop())
    if (context && context.state !== 'closed') await context.close()
    throw error
  }
}
