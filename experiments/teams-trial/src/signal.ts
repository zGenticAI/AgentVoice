// The sums behind the sound tests: the chirp, finding it in what was heard, and how loud a piece of sound is. No
// browser and no Microsoft kit here, so the tests run them as they are.

/** The rate the page listens at (Hz). */
export const RATE = 16000
/** How long the chirp lasts (s). */
export const CHIRP_S = 0.25
/** A match at least this good (0 to 1) is the chirp: speech and noise stay well below it. */
export const FOUND = 0.4

/** The test sound: a sweep from 400 to 3,000 Hz, which speech is never like, with soft ends. */
export function chirp(rate: number): Float32Array {
  const out = new Float32Array(Math.round(CHIRP_S * rate))
  for (let i = 0; i < out.length; i++) {
    const t = i / rate
    const soft = Math.min(1, t / 0.01, (CHIRP_S - t) / 0.01)
    out[i] = 0.4 * soft * Math.sin(2 * Math.PI * (400 * t + ((3000 - 400) / CHIRP_S / 2) * t * t))
  }
  return out
}

/**
 * Where the pattern best matches in what was heard: the sample it starts at, and how well it matches whatever the
 * loudness (0 to 1). null when there is less sound than pattern.
 */
export function find(heard: Float32Array, pattern: Float32Array): { at: number; match: number } | null {
  const n = pattern.length
  if (heard.length < n) return null
  let own = 0
  for (const v of pattern) own += v * v
  let energy = 0
  for (let i = 0; i < n; i++) energy += heard[i] ** 2
  let best = { at: 0, match: 0 }
  for (let at = 0; ; at++) {
    if (energy > 1e-6) {
      let dot = 0
      for (let i = 0; i < n; i++) dot += heard[at + i] * pattern[i]
      const match = Math.abs(dot) / Math.sqrt(energy * own)
      if (match > best.match) best = { at, match }
    }
    if (at + n >= heard.length) return best
    energy = Math.max(0, energy + heard[at + n] ** 2 - heard[at] ** 2)
  }
}

/** How loud a piece of sound is (root mean square, 0 to 1). */
export function loudness(samples: Float32Array): number {
  let sum = 0
  for (const v of samples) sum += v * v
  return samples.length ? Math.sqrt(sum / samples.length) : 0
}

/** How loud that is in decibels, where 0 is the loudest there is. */
export const decibels = (level: number) => Math.round(20 * Math.log10(Math.max(level, 1e-6)))

/** Where it falls quiet for 200 ms, looking from this sample on. null when there was no sound, or it never does. */
export function quietFrom(heard: Float32Array, from: number, rate = RATE): number | null {
  const step = rate / 100
  const levels: number[] = []
  for (let i = 0; i + step <= heard.length; i += step) levels.push(loudness(heard.subarray(i, i + step)))
  const peak = Math.max(0, ...levels)
  if (peak < 0.005) return null
  let quiet = 0
  for (let i = Math.floor(from / step); i < levels.length; i++) {
    quiet = levels[i] < peak / 10 ? quiet + 1 : 0
    if (quiet === 20) return (i - 19) * step
  }
  return null
}

export function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** The last few seconds heard, and nothing older: kept in memory only, never written down. */
export class Ring {
  private readonly data: Float32Array
  readonly rate: number
  /** The sample after the newest one, counted from the start of the clock. */
  end = 0
  constructor(seconds: number, rate = RATE) {
    this.rate = rate
    this.data = new Float32Array(Math.round(seconds * rate))
  }
  /** Adds a block that starts at this sample. A gap before it is filled with silence. */
  push(start: number, block: Float32Array) {
    if (start > this.end) {
      const from = Math.max(this.end, start - this.data.length)
      for (let i = from; i < start; i++) this.data[i % this.data.length] = 0
    }
    for (let i = 0; i < block.length; i++) this.data[(start + i) % this.data.length] = block[i]
    this.end = Math.max(this.end, start + block.length)
  }
  /** What was heard from this sample up to that one: what is too old, or not heard yet, is silence. */
  slice(from: number, to: number): Float32Array {
    const out = new Float32Array(Math.max(0, to - from))
    for (let i = Math.max(from, this.end - this.data.length, 0); i < Math.min(to, this.end); i++) {
      out[i - from] = this.data[i % this.data.length]
    }
    return out
  }
}
