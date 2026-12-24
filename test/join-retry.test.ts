// A join when Recall has no bot free, or is too busy: asked again, with the same key, for as long as somebody waits.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { config } from '../src/config.ts'
import { CREATE_CALL_MS, JOIN_WAIT_MS, type JoinPatience, createBot } from '../src/recall.ts'

const PLAN = { meetingUrl: 'https://us06web.zoom.us/j/123456789?pwd=secret', pageUrl: 'https://alex.example/agent?key=k&token=hidden' }
type Answer = [status: number, body?: string, headers?: Record<string, string>] | Error

/** createBot against these answers, the last one again and again, on a clock that only waits move. */
function recall(t: TestContext, answers: Answer[]) {
  const was = { key: process.env.RECALL_API_KEY, region: config.recallRegion }
  process.env.RECALL_API_KEY = 'test-key'
  ;(config as { recallRegion: string }).recallRegion = 'eu-central-1'
  t.after(() => {
    was.key === undefined ? delete process.env.RECALL_API_KEY : (process.env.RECALL_API_KEY = was.key)
    ;(config as { recallRegion: string }).recallRegion = was.region
  })
  const logged: string[] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => void logged.push(args.join(' ')))
  const requests: { url: string; key: string; body: string }[] = []
  const waits: number[] = []
  let now = 0
  const onWait: { do?: () => void } = {}
  const run = (patience?: JoinPatience) =>
    createBot(PLAN, patience, {
      fetch: (async (url: string, init: { headers: Record<string, string>; body: string }) => {
        const answer = answers[Math.min(requests.length, answers.length - 1)]
        requests.push({ url, key: init.headers['Idempotency-Key'], body: init.body })
        if (answer instanceof Error) throw answer
        return new Response(answer[1] ?? '{}', { status: answer[0], headers: answer[2] })
      }) as unknown as typeof fetch,
      now: () => now,
      sleep: async ms => {
        waits.push(ms / 1000)
        now += ms
        onWait.do?.()
      },
    })
  return { run, requests, waits, logged, onWait }
}
const OK: Answer = [201, '{"id":"bot-1"}']
const NONE: Answer = [507, `no bots for ${PLAN.meetingUrl}`]

test('no bot free: asked again when Recall says, or in 30 s, always with the same key; the log has no link and no token', async t => {
  const r = recall(t, [NONE, [507, '', { 'retry-after': '12' }], OK])
  assert.deepEqual(await r.run(), { id: 'bot-1' })
  assert.deepEqual(r.waits, [30, 12])
  assert.equal(r.requests.length, 3)
  assert.match(r.requests[0].key, /^[0-9a-f-]{36}$/)
  assert.equal(new Set(r.requests.map(q => `${q.url} ${q.key} ${q.body}`)).size, 1)
  assert.deepEqual(r.logged, ['[join] Recall has no bot free (507): asking again in 30 s', '[join] Recall has no bot free (507): asking again in 12 s'])
  const another = recall(t, [OK])
  await another.run()
  assert.notEqual(another.requests[0].key, r.requests[0].key, 'each join its own')
  assert.deepEqual(another.waits, [])
})

test('busy, no answer, or an earlier try still going: asked again, a little later each time', async t => {
  const r = recall(t, [new Error('socket hang up'), [502], [503], [504], [409, 'Another request with this Idempotency-Key is being processed'], [429], OK])
  assert.deepEqual(await r.run(), { id: 'bot-1' })
  assert.deepEqual(r.waits, [1, 2, 4, 8, 15, 5])
})

test('an answer that would be the same again is not asked for again, and says what to do where the owner can do something', async t => {
  for (const [answer, said] of [
    [[402, 'balance'], /^RecallError: Your Recall\.ai credit has run out, so no bot can join\. Top it up at https:\/\/eu-central-1\.recall\.ai\/dashboard\/billing/],
    [[400, 'bad link'], /Recall POST \/bot\/ failed \(400\): bad link/],
    [[401], /failed \(401\)/],
    [[409, 'conflict'], /failed \(409\)/],
    [[500], /failed \(500\)/],
  ] as [Answer, RegExp][]) {
    const r = recall(t, [answer])
    await assert.rejects(r.run(), said)
    assert.equal(r.requests.length, 1)
  }
})

test('it gives up after two minutes, or sooner for one who waits less, and says so', async t => {
  const r = recall(t, [NONE])
  await assert.rejects(r.run(), { name: 'RecallError', status: 507, message: 'Recall.ai has no bot free right now (asked 5 times). Try again in a few minutes.' })
  assert.equal(r.waits.reduce((a, b) => a + b, 0) * 1000, JOIN_WAIT_MS)
  const longer = recall(t, [NONE])
  await assert.rejects(longer.run({ waitMs: 10 * JOIN_WAIT_MS }))
  assert.equal(longer.requests.length, 5)
  const brief = recall(t, [NONE])
  await assert.rejects(brief.run({ waitMs: 5_000 }), /^RecallError: Recall\.ai has no bot free right now\. Try again/)
  assert.deepEqual([brief.requests.length, brief.waits, brief.logged], [1, [], []])
  // The channel waits 150 s, and says 145: the last request has to fit in.
  assert.ok(JOIN_WAIT_MS + CREATE_CALL_MS <= 145_000)
})

test('where a bot may have joined without an answer, it says to look, and says there is none only where that is certain', async t => {
  const unsure = { name: 'BotUnsure', message: /^Recall\.ai did not answer, so a bot may be joining all the same: look in the meeting before you try again/ }
  const lost = new Error('The operation was aborted due to timeout')
  for (const answers of [[lost], [[503]], [lost, new Error('fetch failed', { cause: { code: 'ENOTFOUND' } })], [lost, [429]]] as Answer[][]) {
    const r = recall(t, answers)
    await assert.rejects(r.run(), unsure)
  }
  // An answer to the same key settles it.
  await assert.rejects(recall(t, [lost, NONE]).run(), /no bot free/)
  await assert.rejects(recall(t, [lost, [402]]).run(), /credit has run out/)
  // It never got there.
  const offline = recall(t, [new Error('fetch failed', { cause: { code: 'ENOTFOUND' } })])
  await assert.rejects(offline.run({ waitMs: 5_000 }), /Recall\.ai can't be reached, so no bot was sent/)
})

test('with nobody waiting any more, it asks no more', async t => {
  const gone = new AbortController()
  const r = recall(t, [NONE, OK])
  r.onWait.do = () => gone.abort()
  await assert.rejects(r.run({ signal: gone.signal }), /no bot free/)
  assert.equal(r.requests.length, 1)
  // Unless a bot may have been made: the same key gets it back, and the service then tells it to leave.
  const lost = new Error('The operation was aborted due to timeout')
  const early = new AbortController()
  early.abort()
  const made = recall(t, [lost, [503], OK])
  assert.deepEqual(await made.run({ signal: early.signal }), { id: 'bot-1' })
  assert.equal(new Set(made.requests.map(q => q.key)).size, 1)
  const none = recall(t, [lost, NONE, OK])
  await assert.rejects(none.run({ signal: early.signal }), /no bot free/)
  assert.equal(none.requests.length, 2, 'no bot was made, so that is the end of it')
})
