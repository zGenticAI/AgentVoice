import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FOUND, RATE, Ring, chirp, decibels, find, quietFrom, loudness, median } from '../src/signal.ts'

// Noise that is the same every time.
const noise = (n: number, level: number) => {
  let seed = 7
  return Float32Array.from({ length: n }, () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 1073741824 - 1) * level)
}

test('the chirp is found where it is, quiet and under noise, and not in noise or a voice-like buzz', () => {
  const sweep = chirp(RATE)
  const heard = noise(RATE * 2, 0.03)
  for (let i = 0; i < sweep.length; i++) heard[7777 + i] += sweep[i] * 0.2
  const found = find(heard, sweep)!
  assert.ok(Math.abs(found.at - 7777) <= 2, String(found.at))
  assert.ok(found.match > FOUND)
  assert.ok(find(noise(RATE * 2, 0.3), sweep)!.match < FOUND / 2)
  const buzz = Float32Array.from({ length: RATE * 2 }, (_, i) => ((i * 140) / RATE % 1) * 0.2 - 0.1)
  assert.ok(find(buzz, sweep)!.match < FOUND)
  assert.equal(find(new Float32Array(10), sweep), null)
  assert.equal(find(new Float32Array(RATE), sweep)!.match, 0)
})

test('where it falls quiet, the loudness and the middle value', () => {
  const heard = new Float32Array(RATE)
  heard.fill(0.2, 1600, 4800)
  heard.fill(0.1, 12000, 14000)
  assert.equal(quietFrom(heard, 1600), 4800, 'someone who speaks later does not count')
  assert.equal(quietFrom(heard, 6400), 6400)
  assert.equal(quietFrom(new Float32Array(RATE), 0), null)
  assert.equal(quietFrom(new Float32Array(RATE).fill(0.2), 0), null)
  assert.equal(decibels(0.1), -20)
  assert.ok(Math.abs(loudness(new Float32Array(10).fill(0.5)) - 0.5) < 1e-6)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([]), null)
})

test('the memory of what was heard keeps the last seconds only, with silence in the gaps', () => {
  const ring = new Ring(1, 100)
  ring.push(0, new Float32Array(50).fill(1))
  ring.push(70, new Float32Array(50).fill(2))
  assert.deepEqual([...ring.slice(45, 75)], [...Array(5).fill(1), ...Array(20).fill(0), ...Array(5).fill(2)])
  assert.equal(ring.end, 120)
  assert.deepEqual([...ring.slice(0, 25)], [...Array(20).fill(0), ...Array(5).fill(1)], 'too old is silence')
  assert.deepEqual([...ring.slice(118, 122)], [2, 2, 0, 0], 'not heard yet is silence')
})
