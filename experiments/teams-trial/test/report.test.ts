import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyReport, meaning, summary, verdicts, type Attempt } from '../src/report.ts'

const attempt = (subCode: number, really: Attempt['really'], admitted = true): Attempt =>
  ({ started: '2026-12-30T10:00:00Z', states: [{ state: 'InLobby', at: 900 }], admitted, end: { code: 0, subCode, categories: [] }, really })
const results = (r: ReturnType<typeof emptyReport>) => verdicts(r, 0.4).map(v => v.result)

test("an ending is read from Microsoft's codes, and unknown when they don't say", () => {
  assert.equal(meaning({ code: 0, subCode: 5300 }, true), 'removed')
  assert.equal(meaning({ code: 0, subCode: 4097 }, true), 'ended')
  assert.equal(meaning({ code: 410, subCode: 301005 }, true), 'network')
  assert.equal(meaning({ code: 0, subCode: 5000 }, false), 'unknown', 'never in the meeting, so not removed from it')
  assert.equal(meaning({ code: 0, subCode: 0 }, true), 'left')
  assert.equal(meaning({ code: 496, subCode: 7 }, true), 'network')
  assert.equal(meaning({ code: 0, subCode: 1 }, true), 'unknown')
})

const good = () => {
  const r = emptyReport('2.0.0')
  r.attempts.push(attempt(5300, 'removed'), attempt(4097, 'ended'))
  return Object.assign(r, { sound: 'yes', out: [180, null, 220], in: [150], own: [own(0.05), own(0.1, -90)] })
}
const own = (match: number, level = -20) => ({ match, level, after: 200 })

test('nothing tried is nothing known; a good trial is good all through', () => {
  assert.deepEqual(new Set(results(emptyReport('2.0.0'))), new Set(['not known yet']))
  assert.deepEqual(new Set(results(good())), new Set(['good']))
  assert.match(summary(good(), 0.4), /From it to the others: 200 ms \(180 to 220, heard 2 of 3\)/)
})

test('what was not really shown is not called good, nor a reason to stop', () => {
  const at = (n: number, change: object) => results(Object.assign(good(), change))[n]
  assert.equal(at(0, { answers: { named: 'no' } }), 'not known yet')
  assert.equal(at(2, { in: [null, null] }), 'not known yet', 'a guest that hears nothing cannot say it does not hear itself')
  assert.equal(at(2, { own: [own(0.9, -80), own(0.9, -80)] }), 'not known yet', 'a faint trace')
  assert.equal(at(2, { own: [own(0.9), own(0.1), own(0.1)] }), 'not known yet', 'once in three')
  assert.equal(at(3, { out: [200, null, null] }), 'not known yet')
  assert.equal(at(4, { attempts: [attempt(5000, 'removed'), attempt(7000, 'ended')] }), 'good', 'unlisted, but different')
  assert.equal(at(4, { attempts: [attempt(7000, 'ended')] }), 'not known yet')
  assert.equal(at(4, { attempts: [attempt(9, 'removed'), attempt(9, 'ended')] }), 'stop')
})

test('a join that failed before the door is no refusal', () => {
  const r = emptyReport('2.0.0')
  r.attempts.push(attempt(4525, undefined, false))
  assert.equal(results(r)[0], 'not known yet')
})

test('each reason to stop is said', () => {
  const r = emptyReport('2.0.0')
  r.attempts.push(attempt(9, 'refused', false))
  r.sound = 'none: disabled'
  r.out = [650]
  r.missed = [{ way: 'in', match: 0.31, level: -38 }]
  r.own = [own(0.9)]
  assert.deepEqual(results(r), ['stop', 'stop', 'stop', 'stop', 'not known yet'])
  r.attempts.push(attempt(5003, 'removed'))
  assert.equal(results(r)[4], 'stop')
  assert.match(summary(r, 0.4), /to it, best match 0\.31 of the 0\.4 needed, meeting at -38 dB/)
  assert.match(summary(r, 0.4), /removed: 0\/5003; ended for everyone: not tried/)
})
