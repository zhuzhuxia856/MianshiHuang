import { describe, expect, it } from 'vitest'
import type { AudioChunk } from './capture'
import { trimWavChunk } from './trimWavChunk'

function wavBytes(sampleCount = 160): Uint8Array {
  const buffer = new ArrayBuffer(44 + sampleCount * 2)
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const tag = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) bytes[offset + index] = value.charCodeAt(index)
  }
  tag(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, sampleCount * 2, true)
  for (let index = 0; index < sampleCount; index++) view.setInt16(44 + index * 2, index, true)
  return bytes
}

function chunkFrom(bytes: Uint8Array): AudioChunk {
  return {
    role: 'interviewer',
    wavBase64: btoa(String.fromCharCode(...bytes)),
    startMs: 100,
    endMs: 110
  }
}

function decoded(chunk: AudioChunk): DataView {
  const bytes = Uint8Array.from(atob(chunk.wavBase64), character => character.charCodeAt(0))
  return new DataView(bytes.buffer)
}

describe('trimWavChunk', () => {
  it('cuts on the next PCM sample boundary and preserves the sample rate and end time', () => {
    const input = chunkFrom(wavBytes())
    const output = trimWavChunk(input, 102.01)!
    const view = decoded(output)

    expect(output.role).toBe('interviewer')
    expect(output.startMs).toBe(102.0625)
    expect(output.endMs).toBe(110)
    expect(view.getUint32(4, true)).toBe(view.byteLength - 8)
    expect(view.getUint32(24, true)).toBe(16000)
    expect(view.getUint32(40, true)).toBe((160 - 33) * 2)
    expect(view.getInt16(44, true)).toBe(33)
    expect(view.getInt16(view.byteLength - 2, true)).toBe(159)
  })

  it('returns the original chunk before its start and null after its end', () => {
    const input = chunkFrom(wavBytes())
    expect(trimWavChunk(input, 99)).toBe(input)
    expect(trimWavChunk(input, 110)).toBeNull()
  })

  it.each([
    ['wrong RIFF marker', (bytes: Uint8Array) => { bytes[0] = 0 }],
    ['wrong RIFF length', (bytes: Uint8Array) => { new DataView(bytes.buffer).setUint32(4, 9999, true) }],
    ['stereo format', (bytes: Uint8Array) => { new DataView(bytes.buffer).setUint16(22, 2, true) }],
    ['data outside file', (bytes: Uint8Array) => { new DataView(bytes.buffer).setUint32(40, 9999, true) }],
    ['odd PCM data length', (bytes: Uint8Array) => { new DataView(bytes.buffer).setUint32(40, 319, true) }],
    ['missing data block', (bytes: Uint8Array) => { bytes[36] = 0 }]
  ])('rejects %s', (_label, corrupt) => {
    const bytes = wavBytes()
    corrupt(bytes)
    expect(() => trimWavChunk(chunkFrom(bytes), 105)).toThrow()
  })

  it('rejects truncated files and invalid timestamps', () => {
    expect(() => trimWavChunk(chunkFrom(wavBytes().subarray(0, 30)), 105)).toThrow()
    expect(() => trimWavChunk(chunkFrom(wavBytes()), Number.NaN)).toThrow('音频时间范围无效')
  })
})
