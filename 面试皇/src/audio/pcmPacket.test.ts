import { describe, expect, it } from 'vitest'
import { PcmPacketizer, type PcmPacket } from './pcmPacket'

function frameAt(frequency: number, frameIndex: number): Float32Array {
  return Float32Array.from({ length: 960 }, (_, index) =>
    0.5 * Math.sin(2 * Math.PI * frequency * (frameIndex * 960 + index) / 48000))
}

function samples(packet: PcmPacket): Int16Array {
  const bytes = Uint8Array.from(atob(packet.bytesBase64), character => character.charCodeAt(0))
  const view = new DataView(bytes.buffer)
  return Int16Array.from({ length: bytes.length / 2 }, (_, index) => view.getInt16(index * 2, true))
}

function rms(input: Int16Array): number {
  return Math.sqrt(input.reduce((sum, sample) => sum + sample * sample, 0) / input.length)
}

describe('PCM packetizer', () => {
  it('emits independent 100 ms, 16 kHz mono PCM16 packets in sequence', () => {
    const mic = new PcmPacketizer('self', 125)
    const system = new PcmPacketizer('interviewer', 240)
    const packets: PcmPacket[] = []

    for (let index = 0; index < 10; index++) {
      const micPacket = mic.push(frameAt(1000, index))
      const systemPacket = system.push(frameAt(500, index))
      if (micPacket) packets.push(micPacket)
      if (systemPacket) packets.push(systemPacket)
    }

    expect(packets.map(({ role, sequence, startMs, endMs, sampleRate }) =>
      ({ role, sequence, startMs, endMs, sampleRate }))).toEqual([
      { role: 'self', sequence: 0, startMs: 125, endMs: 225, sampleRate: 16000 },
      { role: 'interviewer', sequence: 0, startMs: 240, endMs: 340, sampleRate: 16000 },
      { role: 'self', sequence: 1, startMs: 225, endMs: 325, sampleRate: 16000 },
      { role: 'interviewer', sequence: 1, startMs: 340, endMs: 440, sampleRate: 16000 }
    ])
    for (const packet of packets) expect(samples(packet)).toHaveLength(1600)
    expect(mic.flush()).toBeNull()
  })

  it('filters out frequencies above the 16 kHz output Nyquist limit', () => {
    const low = new PcmPacketizer('self', 0)
    const high = new PcmPacketizer('self', 0)
    let lowPacket: PcmPacket | null = null
    let highPacket: PcmPacket | null = null
    for (let index = 0; index < 10; index++) {
      lowPacket = low.push(frameAt(1000, index)) ?? lowPacket
      highPacket = high.push(frameAt(12000, index)) ?? highPacket
    }
    expect(lowPacket).not.toBeNull()
    expect(highPacket).not.toBeNull()
    expect(rms(samples(highPacket!))).toBeLessThan(rms(samples(lowPacket!)) * 0.1)
  })

  it('pads a final partial packet and retains its audio', () => {
    const packetizer = new PcmPacketizer('self', 0)
    expect(packetizer.push(frameAt(1000, 0))).toBeNull()
    const packet = packetizer.flush()!
    const output = samples(packet)

    expect(output).toHaveLength(1600)
    expect(rms(output.slice(0, 320))).toBeGreaterThan(5000)
    expect(output.slice(320).every(sample => sample === 0)).toBe(true)
    expect(packetizer.flush()).toBeNull()
  })
})
