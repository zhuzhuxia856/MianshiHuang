import type { AudioChunk } from './capture'

interface WavData {
  bytes: Uint8Array
  dataOffset: number
  dataLength: number
  sampleRate: number
}

function readTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}

function decodeWav(base64: string): WavData {
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    throw new Error('WAV 数据不是有效的 Base64')
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  if (bytes.length < 44) throw new Error('WAV 数据不完整')
  const view = new DataView(bytes.buffer)
  if (readTag(bytes, 0) !== 'RIFF' || readTag(bytes, 8) !== 'WAVE') {
    throw new Error('音频不是 RIFF/WAVE 格式')
  }
  if (view.getUint32(4, true) !== bytes.length - 8) throw new Error('WAV 文件长度不匹配')

  let sampleRate = 0
  let dataOffset = -1
  let dataLength = 0
  let hasFormat = false
  for (let offset = 12; offset < bytes.length;) {
    if (bytes.length - offset < 8) throw new Error('WAV 区块头不完整')
    const tag = readTag(bytes, offset)
    const size = view.getUint32(offset + 4, true)
    const contentOffset = offset + 8
    const contentEnd = contentOffset + size
    if (contentEnd > bytes.length || contentEnd + (size & 1) > bytes.length) {
      throw new Error('WAV 区块超出文件范围')
    }
    if (tag === 'fmt ') {
      if (hasFormat || size < 16) throw new Error('WAV 格式区块无效')
      hasFormat = true
      const format = view.getUint16(contentOffset, true)
      const channels = view.getUint16(contentOffset + 2, true)
      sampleRate = view.getUint32(contentOffset + 4, true)
      const byteRate = view.getUint32(contentOffset + 8, true)
      const blockAlign = view.getUint16(contentOffset + 12, true)
      const bitsPerSample = view.getUint16(contentOffset + 14, true)
      if (format !== 1 || channels !== 1 || bitsPerSample !== 16 ||
          sampleRate === 0 || sampleRate > 192000 || byteRate !== sampleRate * 2 || blockAlign !== 2) {
        throw new Error('仅支持 PCM16 单声道 WAV')
      }
    } else if (tag === 'data') {
      if (dataOffset !== -1 || size % 2 !== 0) throw new Error('WAV 音频数据区块无效')
      dataOffset = contentOffset
      dataLength = size
    }
    offset = contentEnd + (size & 1)
  }
  if (!hasFormat || dataOffset === -1) throw new Error('WAV 缺少格式或音频数据区块')
  return { bytes, dataOffset, dataLength, sampleRate }
}

function encodeWav(data: Uint8Array, sampleRate: number): string {
  const buffer = new ArrayBuffer(44 + data.length)
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const tag = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) bytes[offset + index] = value.charCodeAt(index)
  }
  tag(0, 'RIFF')
  view.setUint32(4, buffer.byteLength - 8, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, data.length, true)
  bytes.set(data, 44)

  let binary = ''
  const step = 0x8000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

export function trimWavChunk(chunk: AudioChunk, startMs: number): AudioChunk | null {
  if (![chunk.startMs, chunk.endMs, startMs].every(Number.isFinite) || chunk.endMs <= chunk.startMs) {
    throw new Error('音频时间范围无效')
  }
  const wav = decodeWav(chunk.wavBase64)
  const trimSamples = Math.max(0, Math.ceil((startMs - chunk.startMs) * wav.sampleRate / 1000 - 1e-9))
  if (startMs >= chunk.endMs || trimSamples >= wav.dataLength / 2) return null
  if (trimSamples === 0) return chunk

  const cutBytes = trimSamples * 2
  const remaining = wav.bytes.subarray(wav.dataOffset + cutBytes, wav.dataOffset + wav.dataLength)
  return {
    ...chunk,
    wavBase64: encodeWav(remaining, wav.sampleRate),
    startMs: chunk.startMs + trimSamples / wav.sampleRate * 1000
  }
}
