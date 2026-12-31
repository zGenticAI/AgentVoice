// The whole trial in a real Chrome without a window, with a pretend meeting in place of Microsoft's kit.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { findChrome, openChrome, start } from '../server.ts'

const chrome = findChrome()
const identities = { endpoint: 'http://127.0.0.1:9', token: async (who: string) => ({ token: jwt, userId: who }), remove: async () => 0 }
// The kit's credential reads only when a token runs out.
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = `${part({ alg: 'none' })}.${part({ exp: 4102444800 })}.x`

async function trial(t: TestContext, link: string) {
  const reports = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-trial-test-'))
  const it = await start({ name: 'Nova - AI assistant (test)', link, headless: true, identities, reports, kit: path.join(import.meta.dirname, 'fake-kit.ts'), log: () => {} })
  const browser = openChrome(chrome!, it.address, { headless: true, more: process.getuid?.() === 0 ? ['--no-sandbox'] : [] })
  t.after(async () => {
    await it.stop()
    await browser.close()
    fs.rmSync(reports, { recursive: true, force: true })
  })
  await Promise.race([it.done, new Promise((_, no) => setTimeout(no, 100_000, new Error('it took too long')).unref())])
  return { report: it.report(), text: fs.readFileSync(it.file, 'utf8') }
}

const each = { skip: !chrome && 'no Chrome', timeout: 120_000 }
describe('the trial', { concurrency: true }, () => {
test('it joins, is measured against the second guest, shares and leaves', each, async t => {
  const { report, text } = await trial(t, 'https://teams.microsoft.com/meet/123?p=secret')
  assert.deepEqual(report.attempts[0].states.map(s => s.state), ['Connecting', 'InLobby', 'Connected', 'Disconnected'])
  assert.equal(report.sound, 'yes')
  assert.equal(report.out.length, 8)
  // The pretend meeting is 120 ms late: the page says so, give or take what a browser holds back.
  for (const ms of [...report.out, ...report.in]) assert.ok(ms !== null && ms >= 100 && ms < 320, `${report.out} | ${report.in}`)
  assert.deepEqual(report.missed, [])
  for (const ms of report.tail) assert.ok(ms !== null && ms >= 90 && ms < 400, String(report.tail))
  assert.ok(report.own.length === 8 && report.own.every(o => o.match < 0.4), `it doesn't hear itself: ${JSON.stringify(report.own)}`)
  assert.match(text, /leaving by itself/)
  assert.equal(report.camera?.width, 1280)
  assert.ok(report.camera.fps > 9, String(report.camera.fps))
  assert.equal(report.screen?.width, 1280)
  assert.equal(report.people, 1)
  assert.equal(report.speakers, 1)
  assert.ok(report.marks.length && report.marks.every(ms => ms > 0 && ms < 700), String(report.marks))
  assert.doesNotMatch(text, /Priya|secret|teams\.microsoft/, 'no names and no link')
})

test('a guest turned away is reported as not let in', each, async t => {
  const { report } = await trial(t, 'https://teams.microsoft.com/meet/123?end=refused')
  assert.equal(report.attempts[0].admitted, false)
  assert.equal(report.attempts[0].end?.subCode, 5854)
})

test("a meeting whose sound Microsoft's kit holds back is a reason to stop", each, async t => {
  const { report, text } = await trial(t, 'https://teams.microsoft.com/meet/123?deaf')
  assert.match(String(report.sound), /^none: .*disabled/)
  assert.match(text, /The meeting's sound reaches it \| \*\*stop\*\*/)
})

test('a meeting that plays its own sound back to it is a reason to stop', each, async t => {
  const { text } = await trial(t, 'https://teams.microsoft.com/meet/123?own')
  assert.match(text, /It doesn't hear itself \| \*\*stop\*\*/)
})
})
