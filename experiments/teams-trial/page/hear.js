// Hands the page what this guest hears, as 16 kHz samples counted on the audio clock (48 kHz in, one in three out).
class Hear extends AudioWorkletProcessor {
  sum = 0
  start = -1
  block = new Float32Array(320)
  filled = 0
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      const frame = currentFrame + i
      this.sum += channel[i]
      if (frame % 3 !== 2) continue
      if (!this.filled) this.start = (frame - 2) / 3
      this.block[this.filled++] = this.sum / 3
      this.sum = 0
      if (this.filled < this.block.length) continue
      this.port.postMessage({ start: this.start, block: this.block })
      this.block = new Float32Array(320)
      this.filled = 0
    }
    return true
  }
}
registerProcessor('hear', Hear)
