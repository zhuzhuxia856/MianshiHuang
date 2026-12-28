export type PcmRole = 'self' | 'interviewer'

export interface PcmPacket {
  role: PcmRole
  sequence: number
  startMs: number
  endMs: number
  sampleRate: 16000
  bytesBase64: string
}

const INPUT_SAMPLE_RATE = 48000
const INPUT_FRAME_SAMPLES = 960
const OUTPUT_SAMPLE_RATE = 16000
const OUTPUT_FRAME_SAMPLES = 320
const PACKET_FRAMES = 5
const FILTER_TAPS = 31
const FILTER_HISTORY = FILTER_TAPS - 1

function makeLowPassFilter(): Float64Array {
  const coefficients = new Float64Array(FILTER_TAPS)
  const midpoint = FILTER_HISTORY / 2
  const cutoff = 0.15 // 7.2 kHz, below the 8 kHz output Nyquist limit.
  let sum = 0
  for (let index = 0; index < FILTER_TAPS; index++) {
    const distance = index - midpoint
    const sinc = distance === 0
      ? 2 * cutoff
      : Math.sin(2 * Math.PI * cutoff * distance) / (Math.PI * distance)
    const window = 0.54 - 0.46 * Math.cos(2 * Math.PI * index / FILTER_HISTORY)
    coefficients[index] = sinc * window
    sum += coefficients[index]
  }
  for (let index = 0; index < FILTER_TAPS; index++) coefficients[index] /= sum
  return coefficients
}

const lowPassFilter = makeLowPassFilter()

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

export class PcmPacketizer {
  private readonly history = new Float32Array(FILTER_HISTORY)
  private readonly samples = new ArrayBuffer(OUTPUT_FRAME_SAMPLES * PACKET_FRAMES * 2)
  private readonly sampleView = new DataView(this.samples)
  private bufferedFrames = 0
  private sequence = 0
  private nextStartMs: number

  constructor(private readonly role: PcmRole, startMs: number) {
    this.nextStartMs = startMs
  }

  push(frame: Float32Array): PcmPacket | null {
    if (frame.length !== INPUT_FRAME_SAMPLES) {
      throw new Error(`Expected ${INPUT_FRAME_SAMPLES} samples at ${INPUT_SAMPLE_RATE} Hz`)
    }
    const source = new Float32Array(FILTER_HISTORY + frame.length)
    source.set(this.history)
    source.set(frame, FILTER_HISTORY)
    const packetOffset = this.bufferedFrames * OUTPUT_FRAME_SAMPLES
    for (let index = 0; index < OUTPUT_FRAME_SAMPLES; index++) {
      const sourceIndex = FILTER_HISTORY + index * (INPUT_SAMPLE_RATE / OUTPUT_SAMPLE_RATE)
      let sample = 0
      for (let tap = 0; tap < FILTER_TAPS; tap++) sample += source[sourceIndex - tap] * lowPassFilter[tap]
      const clamped = Math.max(-1, Math.min(1, sample))
      this.sampleView.setInt16((packetOffset + index) * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    }
    this.history.set(source.subarray(frame.length))
    this.bufferedFrames++
    return this.bufferedFrames === PACKET_FRAMES ? this.emit() : null
  }

  flush(): PcmPacket | null {
    if (!this.bufferedFrames) return null
    // A fixed-size final packet preserves the 100 ms transport framing.
    new Uint8Array(this.samples).fill(0, this.bufferedFrames * OUTPUT_FRAME_SAMPLES * 2)
    return this.emit()
  }

  private emit(): PcmPacket {
    const startMs = this.nextStartMs
    this.nextStartMs += PACKET_FRAMES * INPUT_FRAME_SAMPLES / INPUT_SAMPLE_RATE * 1000
    this.bufferedFrames = 0
    return {
      role: this.role,
      sequence: this.sequence++,
      startMs,
      endMs: this.nextStartMs,
      sampleRate: OUTPUT_SAMPLE_RATE,
      bytesBase64: toBase64(new Uint8Array(this.samples))
    }
  }
}
