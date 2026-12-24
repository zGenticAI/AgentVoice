// What the meeting is told while Alex works on a question: "Thinking…" and "Go ahead" on the bot page, "One moment."
// when Claude is slow, and a line that says so when an answer failed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MeetingSession, PAGE_ERRORS } from '../src/pipeline/session.ts'
import { FAILED_LINE, FIXED_LINES, SLOW_LINE, SLOW_LINES } from '../src/consent.ts'
import type { BrainEvent } from '../src/brain/brain.ts'

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: (Buffer | string)[] = []
  send(data: Buffer | string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  terminate() { this.readyState = 3 }
  controls() { return this.sent.filter(m => typeof m === 'string').map(m => JSON.parse(m as string)) }
  /** What the page was told Alex is doing, in order. */
  doing() { return this.controls().filter(c => c.type === 'doing').map(c => c.state) }
}

class FakeFlux extends EventEmitter {
  send() {}
  close() { setImmediate(() => this.emit('close', 1000, '')) }
  turn(event: string, transcript: string) { this.emit('turn', { type: 'TurnInfo', event, turn_index: 1, transcript }) }
  endTurn(text: string) { this.turn('EndOfTurn', text) }
}

let meetings = 0
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const settle = () => sleep(30)
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(10)
  assert.ok(done(), 'waited 3 s for it')
}

function setup(opts: {
  respond: (latest: string, signal?: AbortSignal) => AsyncGenerator<BrainEvent>
  speak?: (text: string) => AsyncGenerator<Buffer>
  slowAfterMs?: number
  calledWindowMs?: number
}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  const spoken: string[] = []
  const meetingKey = `doing-${process.pid}-${++meetings}`
  const session = new MeetingSession(ws as any, { meetingKey, botId: `bot-${meetingKey}`, platform: 'Zoom' }, {
    brain: { respond: ({ latest, signal }: { latest: string; signal?: AbortSignal }) => opts.respond(latest, signal) } as any,
    bridge: { ask: async () => null, notify: () => {} } as any,
    brief: () => '',
    flux: () => flux as any,
    speak: async function* (text: string) {
      spoken.push(text)
      yield* opts.speak?.(text) ?? [Buffer.alloc(320)]
    },
    recall: { sendChat: async () => {}, leaveCall: async () => {}, deleteMedia: async () => true, howBotEnded: async () => ({ kind: 'ended', sub_code: 'call_ended_by_host' }) as const },
    writeMinutes: async () => Promise.reject(new Error('no minutes in these tests')),
    greetDelayMs: 60_000,
    slowAfterMs: opts.slowAfterMs ?? 60_000,
    calledWindowMs: opts.calledWindowMs,
  })
  return { ws, flux, spoken, session }
}

const say = (text: string): BrainEvent => ({ kind: 'say', text })
const quiet = (t: { mock: any }) => {
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
}

test('an answer Claude fails to give: Alex says so, the page says so first, and the next question is answered', async t => {
  quiet(t)
  const s = setup({
    respond: async function* (latest) {
      if (latest.includes('timeline')) throw new Error('529 overloaded')
      yield say('Twelve dollars.')
    },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 0)
  assert.deepEqual(s.spoken, [FAILED_LINE])
  const told = s.ws.controls()
  const at = (type: string) => told.findIndex(c => c.type === type)
  assert.deepEqual(told[at('error')], { type: 'error', message: PAGE_ERRORS.answer })
  assert.ok(at('error') < at('speaking'), 'the voice then clears it from the page')
  await until(() => s.ws.doing().at(-1) === '')
  assert.deepEqual(s.session.whyNotAnswered(1).lines!.map(l => /failed/.test(l.why)), [true])
  s.flux.endTurn('Alex, how much is it?')
  await until(() => s.spoken.length > 1)
  assert.deepEqual(s.spoken, [FAILED_LINE, 'Twelve dollars.'])
  s.session.end()
})

test('an answer that breaks off partway: Alex says so too', async t => {
  quiet(t)
  const s = setup({
    respond: async function* () { yield say('It starts in May.'); throw new Error('the stream dropped') },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 1)
  assert.deepEqual(s.spoken, ['It starts in May.', FAILED_LINE])
  s.session.end()
})

test('ElevenLabs down: the line is a kept one, and when even that fails nothing is tried again', async t => {
  quiet(t)
  assert.ok(FIXED_LINES.includes(FAILED_LINE) && FIXED_LINES.includes(SLOW_LINE), 'both play from the kept audio')
  const s = setup({
    respond: async function* () { yield say('It starts in May.') },
    speak: async function* () { throw new Error('ElevenLabs 503') },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 1)
  await settle()
  assert.deepEqual(s.spoken, ['It starts in May.', FAILED_LINE])
  assert.equal(s.ws.controls().filter(c => c.type === 'error').length, 1)
  s.session.end()
})

test('an answer that was stopped is not a failed one: nothing is said', async t => {
  quiet(t)
  const s = setup({
    respond: async function* (_latest, signal) {
      await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))))
    },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.ws.doing().at(-1) === 'thinking')
  s.flux.endTurn('Alex, never mind.')
  await settle()
  assert.deepEqual(s.spoken, [])
  assert.deepEqual(s.ws.doing(), ['thinking', ''])
  s.session.end()
})

test('Claude slow to start: "One moment." once, then the answer; not when it is quick', async t => {
  quiet(t)
  let give!: () => void
  const s = setup({
    slowAfterMs: 20,
    respond: async function* (latest) {
      if (latest.includes('timeline')) await new Promise<void>(r => (give = r))
      yield say('In May.')
      await sleep(60)
      yield say('Then June.')
    },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 0)
  await sleep(60)
  assert.deepEqual(s.spoken, [SLOW_LINE])
  give()
  await until(() => s.spoken.length > 2)
  assert.deepEqual(s.spoken, [SLOW_LINE, 'In May.', 'Then June.'], 'the wait between sentences is no reason')
  await until(() => !(s.session as any).turn)
  s.flux.endTurn("Alex, what's the timeline for sales?")
  await until(() => s.spoken.length > 3)
  assert.equal(s.spoken[3], SLOW_LINES[1], 'in other words the next time')
  give()
  s.session.end()

  const quick = setup({ slowAfterMs: 1000, respond: async function* () { yield say('In May.') } })
  quick.flux.endTurn("Alex, what's the timeline?")
  await until(() => quick.spoken.length > 0)
  assert.deepEqual(quick.spoken, ['In May.'])
  quick.session.end()
})

test('a failure while Alex says "One moment." is still told, not left unhandled', async t => {
  quiet(t)
  let speaking!: () => void
  const s = setup({
    slowAfterMs: 20,
    respond: async function* () { await sleep(60); throw new Error('529 overloaded') },
    speak: async function* (text) {
      if (text === SLOW_LINE) await new Promise<void>(r => (speaking = r))
      yield Buffer.alloc(320)
    },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 0)
  await sleep(100)
  speaking()
  await until(() => s.spoken.length > 1)
  assert.deepEqual(s.spoken, [SLOW_LINE, FAILED_LINE])
  s.session.end()
})

test('talking over "One moment." stops that line only: the answer still comes, once they have finished', async t => {
  quiet(t)
  let give!: () => void
  const s = setup({
    slowAfterMs: 20,
    respond: async function* () { await new Promise<void>(r => (give = r)); yield say('In May.') },
    // Two seconds of it, so the page is still playing it when someone talks.
    speak: async function* (text) { yield Buffer.alloc(text === SLOW_LINE ? 64_000 : 320) },
  })
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.spoken.length > 0)
  await settle()
  s.flux.turn('StartOfTurn', 'No')
  s.flux.turn('Update', 'No, we need to move on')
  assert.ok(s.ws.controls().some(c => c.type === 'clear'), 'the line stops')
  give()
  await settle()
  const audio = () => s.ws.sent.filter(m => typeof m !== 'string').length
  assert.equal(audio(), 1, 'the answer waits for them')
  s.flux.turn('EndOfTurn', 'No, we need to move on.')
  await until(() => audio() === 2)
  assert.deepEqual(s.spoken, [SLOW_LINE, 'In May.'])
  s.session.end()
})

test('"One moment." is not said over someone who is talking', async t => {
  quiet(t)
  const s = setup({ slowAfterMs: 20, respond: async function* () { await sleep(80); yield say('In May.') } })
  s.flux.endTurn("Alex, what's the timeline?")
  s.flux.turn('StartOfTurn', 'for the')
  await sleep(150)
  s.flux.turn('EndOfTurn', 'Hmm.')
  await until(() => s.spoken.length > 0)
  assert.deepEqual(s.spoken, ['In May.'])
  s.session.end()
})

test('the page is told Alex is thinking from the question to the end of its turn, and once per change', async t => {
  quiet(t)
  let give!: () => void
  const s = setup({ respond: async function* () { await new Promise<void>(r => (give = r)); yield say('In May.'); yield say('Then June.') } })
  await settle()
  assert.deepEqual(s.ws.doing(), [])
  s.flux.endTurn('So the pilot went well.')
  await settle()
  assert.deepEqual(s.ws.doing(), [], 'not for a line that is not for Alex')
  s.flux.endTurn("Alex, what's the timeline?")
  await settle()
  assert.deepEqual(s.ws.doing(), ['thinking'])
  give()
  await until(() => s.spoken.length > 1)
  await settle()
  assert.deepEqual(s.ws.doing(), ['thinking', ''])
  s.session.end()
})

test('just "Alex?", or an answer that ends on a question: the page says go ahead, until the window closes', async t => {
  quiet(t)
  const s = setup({ calledWindowMs: 150, respond: async function* () { yield say('In May. Shall I go into detail?') } })
  s.flux.endTurn('Alex?')
  await settle()
  assert.deepEqual(s.ws.doing(), ['go ahead'])
  assert.deepEqual(s.spoken, [], 'it says nothing')
  await until(() => s.ws.doing().at(-1) === '')
  s.flux.endTurn("Alex, what's the timeline?")
  await until(() => s.ws.doing().length === 4)
  assert.deepEqual(s.ws.doing(), ['go ahead', '', 'thinking', 'go ahead'])
  s.flux.endTurn('Anyway, back to the budget with everyone.')
  await settle()
  assert.ok(s.ws.doing().slice(4).includes('thinking'), 'the next line goes to Alex')
  s.session.end()
})

test('a page that comes back is told again what Alex is doing', async t => {
  quiet(t)
  const s = setup({ respond: async function* () { yield say('In May.') } })
  s.flux.endTurn('Alex?')
  await settle()
  const back = new FakeSocket()
  s.session.attach(back as any, { got: 0 })
  const types = back.controls().map(c => c.type)
  assert.ok(types.indexOf('doing') > types.indexOf('ready'))
  assert.deepEqual(back.doing(), ['go ahead'])
  s.session.end()
})
