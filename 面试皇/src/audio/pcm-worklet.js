class PcmSlicer extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Float32Array(960)
    this.offset = 0
  }

  process(inputs) {
    const channels = inputs[0]
    if (!channels?.length) return true
    const first = channels[0]
    const second = channels[1]
    for (let i = 0; i < first.length; i++) {
      this.frame[this.offset++] = second ? (first[i] + second[i]) / 2 : first[i]
      if (this.offset === this.frame.length) {
        const complete = this.frame
        this.port.postMessage(complete, [complete.buffer])
        this.frame = new Float32Array(960)
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor('pcm-slicer', PcmSlicer)
