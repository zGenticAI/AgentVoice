// Lines that come straight after a question, before the meeting has heard Alex's answer: the rest of the question, a
// second question, or people talking. None of them may lose the question. And talk over "let me check", which stops that
// line and nothing else.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { FOLLOW_ON_MAX, FOLLOW_ON_MS, MeetingSession } from '../src/pipeline/session.ts'
import { JOIN_LINE } from '../src/consent.ts'
import type { BrainEvent } from '../src/brain/brain.ts'
import type { SessionAnswer } from '../src/bridge.ts'

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: (Buffer | string)[] = []
  send(data: Buffer | string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  kinds() { return this.sent.filter(d => typeof d === 'string').map(d => JSON.parse(d as string).type).filter(t => ['pause', 'resume', 'clear'].includes(t)) }
  /** How many pieces of audio went out to the page: one for each line said. */
  get audio() { return this.sent.filter(d => typeof d !== 'string').length }
}

class FakeFlux extends EventEmitter {
  closed = false
  send() {}
  close() { if (!this.closed) { this.closed = true; setImmediate(() => this.emit('close', 1005, '')) } }
  turn(event: string, transcript: string) { this.emit('turn', { type: 'TurnInfo', event, turn_index: 0, transcript }) }
}

const Q = "Alex, what's the timeline?"
const ANSWER = 'The pilot starts in March and runs through to the end of May.'
const settle = (ms = 25) => new Promise(r => setTimeout(r, ms))
/** Waits until something has happened, however slow the machine's timers are. What it waited for is asserted after. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await settle(10)
}
let n = 0

interface Options {
  /** What Claude does with a line. By default it says ANSWER. */
  reply?: (latest: string) => BrainEvent
  /** Claude waits for this before it gives anything. */
  claude?: () => Promise<void>
  ask?: (q: unknown, ms: unknown, signal: AbortSignal) => Promise<SessionAnswer | null>
  greetDelayMs?: number
  /** How long a noise holds an answer back. */
  pauseMaxMs?: number
}

/** A session on a clock the test moves (at). Every line plays for 5 s on the page, and goes out at once. */
function start(opts: Options = {}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  let now = 5_000_000
  const answered: { latest: string; inParts: boolean }[] = []
  const session = new MeetingSession(ws as any, { meetingKey: `follow-on-${process.pid}-${++n}` }, {
    brain: {
      async *respond(i: { latest: string; inParts?: boolean; signal: AbortSignal }) {
        answered.push({ latest: i.latest, inParts: i.inParts === true })
        await opts.claude?.()
        if (!i.signal.aborted) yield opts.reply?.(i.latest) ?? { kind: 'say', text: ANSWER }
      },
    } as any,
    bridge: { ask: opts.ask ?? (async () => null), notify: () => {} } as any,
    brief: () => '',
    flux: () => flux as any,
    speak: async function* (text: string) {
      yield Buffer.alloc((text === JOIN_LINE ? 400 : 5000) * 32)
    },
    greetDelayMs: opts.greetDelayMs ?? 60_000, sttFlushMs: 0, leaveDelayMs: 0, pauseMaxMs: opts.pauseMaxMs ?? 40,
    clock: () => now,
  })
  return {
    ws, flux, session, answered,
    lines: () => answered.map(a => a.latest),
    said: () => session.transcript.lines.filter(l => l.role === 'agent').map(l => l.text),
    verdicts: () => session.whyNotAnswered(50).lines!.map(v => `${v.read}/${v.did}`),
    at: (ms: number) => (now = 5_000_000 + ms),
    /** Someone's whole turn, as Flux sends it. */
    talk: (text: string) => {
      flux.turn('StartOfTurn', text.split(' ')[0])
      flux.turn('Update', text.replace(/[?.]$/, ''))
      flux.turn('EndOfTurn', text)
    },
    done: () => session.transcript.delete(),
  }
}

/** Something that waits until the test opens it. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>(r => (open = r))
  return { open, wait: () => opened }
}

test('a question split by a pause is answered as one: the rest comes while Claude is thinking', async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', 'Alex, can you tell us')
  await settle()
  s.at(900)
  s.talk('what the timeline is for the pilot?')
  claude.open()
  await settle()
  assert.deepEqual(s.answered, [
    { latest: 'Alex, can you tell us', inParts: false },
    { latest: 'Alex, can you tell us what the timeline is for the pilot?', inParts: true },
  ])
  assert.deepEqual(s.said(), [ANSWER], 'the first half alone is never answered')
  assert.deepEqual(s.verdicts(), ['asked/joined', 'follow_on/answered'])
  s.done()
})

test('the rest of a question said over the first word of the answer is answered too', async () => {
  const s = start()
  s.flux.turn('EndOfTurn', 'Alex, can you tell us')
  await settle()
  s.at(500)
  s.talk('what the timeline is for the pilot?')
  await settle()
  assert.deepEqual(s.lines(), ['Alex, can you tell us', 'Alex, can you tell us what the timeline is for the pilot?'])
  assert.deepEqual(s.ws.kinds(), ['pause', 'clear'])
  assert.equal(s.said().at(-1), ANSWER)
  assert.deepEqual(s.verdicts(), ['asked/joined', 'follow_on/answered'])
  s.done()
})

test('no answer starts over someone who is still talking, and it starts at once when their turn adds nothing', async () => {
  const s = start()
  s.flux.turn('EndOfTurn', Q)
  s.flux.turn('StartOfTurn', 'Okay') // before any audio is here
  s.flux.turn('Update', 'Okay thanks')
  await settle(80) // longer than pauseMaxMs: words came, so it is not a noise
  assert.equal(s.ws.audio, 0)
  s.flux.turn('EndOfTurn', 'Okay, thanks.')
  await settle()
  assert.equal(s.ws.audio, 1)
  assert.deepEqual(s.lines(), [Q], 'Claude is not asked again')
  assert.deepEqual(s.ws.kinds(), [])
  s.done()
})

test('a noise before the answer holds it for a moment only, and words after it still stop Alex', async () => {
  const s = start({ pauseMaxMs: 400 })
  s.flux.turn('EndOfTurn', Q)
  s.flux.turn('StartOfTurn', '')
  await settle(20)
  assert.equal(s.ws.audio, 0)
  await until(() => s.ws.audio === 1)
  assert.equal(s.ws.audio, 1, 'the turn is still open, but no words came')
  s.at(300)
  s.flux.turn('Update', 'for the second')
  assert.deepEqual(s.ws.kinds(), ['clear'])
  s.flux.turn('EndOfTurn', 'for the second phase')
  await settle()
  assert.equal(s.lines().at(-1), `${Q} for the second phase`)
  s.done()
})

test('two questions close together are both answered, however slow Claude is', async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', Q)
  await settle()
  s.at(FOLLOW_ON_MS + 2000)
  s.talk('And Alex, what about the budget?')
  claude.open()
  await settle()
  assert.equal(s.lines().at(-1), `${Q} And Alex, what about the budget?`)
  assert.deepEqual(s.verdicts(), ['asked/joined', 'asked/answered'])
  s.done()
})

test('a new question once the meeting has heard an answer is a question on its own', async () => {
  const s = start()
  s.flux.turn('EndOfTurn', Q)
  await settle()
  s.at(2500)
  s.talk('Alex, what about the budget?')
  await settle()
  assert.deepEqual(s.lines(), [Q, 'Alex, what about the budget?'])
  assert.deepEqual(s.verdicts(), ['asked/cut_off', 'asked/answered'])
  s.done()
})

test('talk to someone else that stops an answer before it was heard: Alex starts the answer again', async () => {
  const s = start()
  s.flux.turn('EndOfTurn', Q)
  await settle()
  s.at(600)
  s.talk('Can you see my screen, Bob?')
  await settle()
  assert.deepEqual(s.lines(), [Q, Q])
  assert.equal(s.said().at(-1), ANSWER)
  assert.deepEqual(s.verdicts(), ['asked/answered', 'no_name/nothing'])
  s.done()
})

test('words later in an answer, thanks, and the floor taken for the room still stop Alex for good', async () => {
  for (const [ms, line] of [[2500, 'what about the second phase'], [600, 'Okay, thanks.'], [600, 'No, we need to move on.'], [600, 'Hold on, that is wrong.']] as const) {
    const s = start()
    s.flux.turn('EndOfTurn', Q)
    await settle()
    s.at(ms)
    s.talk(line)
    await settle()
    assert.deepEqual(s.lines(), [Q], line)
    assert.equal(s.verdicts()[0], 'asked/cut_off', line)
    s.done()
  }
})

test('"never mind" straight after a question needs no name, and drops it', async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', Q)
  await settle()
  s.talk('Never mind.')
  claude.open()
  await settle()
  assert.equal(s.ws.audio, 0)
  assert.deepEqual(s.verdicts(), ['asked/cut_off', 'cancel/stopped'])
  s.done()
})

test('talk long after a question is not read into it', async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', Q)
  await settle()
  s.at(FOLLOW_ON_MS + 1)
  s.talk('I think we should ship it soon')
  claude.open()
  await settle()
  assert.deepEqual(s.lines(), [Q])
  assert.deepEqual(s.said(), [ANSWER])
  s.done()
})

test(`a room that talks on starts Alex over at most ${FOLLOW_ON_MAX} times`, async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', Q)
  for (let i = 0; i < FOLLOW_ON_MAX + 3; i++) {
    await settle(5)
    s.talk(`and then there is item ${i}`)
  }
  claude.open()
  await settle()
  assert.equal(s.lines().length, 1 + FOLLOW_ON_MAX)
  assert.deepEqual(s.said(), [ANSWER])
  s.done()
})

test(`talk over the start of every answer: after ${FOLLOW_ON_MAX} tries Alex gives way`, async () => {
  const s = start()
  s.flux.turn('EndOfTurn', Q)
  await settle()
  for (let i = 1; i <= FOLLOW_ON_MAX + 2; i++) {
    s.at(i * 600)
    s.talk('Can you see my screen, Bob?')
    await settle()
  }
  assert.equal(s.lines().length, 1 + FOLLOW_ON_MAX)
  assert.equal(s.verdicts()[0], 'asked/cut_off')
  s.done()
})

test('the name can come in the second half: "What\'s the timeline?" then "Alex?"', async () => {
  const s = start()
  s.talk("What's the timeline?")
  s.at(1500)
  s.talk('Alex?')
  await settle()
  assert.deepEqual(s.answered, [{ latest: "What's the timeline? Alex?", inParts: true }])
  assert.deepEqual(s.verdicts(), ['no_name/joined', 'follow_on/answered'])
  s.done()
})

test('a topic, a pause, then the question: only the two together ask Alex something', async () => {
  const s = start()
  s.talk('Alex, about the budget')
  await settle()
  assert.deepEqual(s.lines(), [])
  s.at(1500)
  s.talk('how much is left?')
  await settle()
  assert.deepEqual(s.lines(), ['Alex, about the budget how much is left?'])
  // Not after a hello, which anyone may follow, nor once some time has passed.
  s.at(20_000)
  s.talk('Hi Alex.')
  s.talk('How was your weekend?')
  s.at(40_000)
  s.talk('Alex, about the budget')
  s.at(40_000 + FOLLOW_ON_MS + 1)
  s.talk('how much is left?')
  await settle()
  assert.equal(s.lines().length, 1)
  s.done()
})

/** A session whose answers come from Sam's session, when the test says. */
function handed() {
  let answer!: (a: SessionAnswer | null) => void
  let gaveUp = 0
  const s = start({
    reply: question => ({ kind: 'ask_session', question }),
    ask: (_q, _ms, signal) =>
      new Promise(resolve => {
        answer = resolve
        signal.addEventListener('abort', () => (gaveUp++, resolve(null)), { once: true })
      }),
  })
  return { ...s, answer: (spoken: string) => answer({ spoken }), gaveUp: () => gaveUp }
}

test('"Okay, thanks." or a side conversation over "let me check" stops that line, not the question', async () => {
  for (const line of ['Okay, thanks.', "Okay, that's fine, thanks.", 'Can you see my screen, Bob?', 'I think the build is green']) {
    const s = handed()
    s.flux.turn('EndOfTurn', 'Alex, what is the status of the API work?')
    await settle()
    s.at(600)
    s.talk(line)
    await settle()
    assert.equal(s.gaveUp(), 0, line)
    assert.equal(s.ws.kinds().at(-1), 'clear', line)
    s.answer('It is on track for March.')
    await settle()
    assert.equal(s.said().at(-1), 'It is on track for March.', line)
    assert.equal(s.lines().length, 1, line)
    assert.equal(s.verdicts()[0], 'asked/session_answered', line)
    s.done()
  }
})

test('the answer from Sam\'s session waits for whoever talked over "let me check" to finish', async () => {
  const s = handed()
  s.flux.turn('EndOfTurn', 'Alex, what is the status of the API work?')
  await settle()
  s.at(600)
  s.flux.turn('StartOfTurn', 'So')
  s.flux.turn('Update', 'So the build is')
  s.answer('It is on track for March.')
  await settle()
  assert.equal(s.ws.audio, 1, 'only the checking line')
  s.flux.turn('EndOfTurn', 'So the build is green.')
  await settle()
  assert.equal(s.ws.audio, 2)
  s.done()
})

test("the rest of a question already handed over goes to Sam's session with it, and never mind still drops it", async () => {
  const s = handed()
  s.flux.turn('EndOfTurn', 'Alex, can you tell us')
  await settle()
  s.at(600)
  s.talk('what the status of the API work is?')
  await settle()
  assert.equal(s.gaveUp(), 1, 'half a question is not worth an answer')
  assert.equal(s.lines().at(-1), 'Alex, can you tell us what the status of the API work is?')
  s.talk('Alex, never mind.')
  await settle()
  assert.equal(s.gaveUp(), 2)
  s.done()
})

test('questions asked during the consent line are all answered after it', async () => {
  const s = start({ greetDelayMs: 0 })
  await until(() => (s.session as any).greeting !== null)
  s.talk(Q)
  s.talk('Alex, who is on the team?')
  await until(() => s.lines().length > 0)
  await settle()
  assert.deepEqual(s.lines(), [`${Q} Alex, who is on the team?`])
  assert.deepEqual(s.verdicts(), ['asked/joined', 'asked/answered'])
  s.done()
})

test('the minutes get two questions as two, and a split one whole', async () => {
  const claude = gate()
  const s = start({ claude: claude.wait })
  s.flux.turn('EndOfTurn', 'Alex, can you tell us')
  await settle()
  s.talk('what the timeline is?')
  await settle()
  s.talk('Alex, who is on the team?')
  claude.open()
  await settle()
  assert.deepEqual((s.session as any).questions, ['Alex, can you tell us what the timeline is?', 'Alex, who is on the team?'])
  s.done()
})
