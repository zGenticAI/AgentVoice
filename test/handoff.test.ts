import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MeetingSession } from '../src/pipeline/session.ts'
import { SessionBridge, type SessionAnswer } from '../src/bridge.ts'
import { CHECKING_LINE, CHECKING_LINES, PROGRESS_LINE, PROGRESS_LINES, NOT_YET_LINE, SESSION_OFFLINE_LINE } from '../src/consent.ts'
import type { BrainEvent } from '../src/brain/brain.ts'
import { sessionHandlers } from '../src/sessions.ts'

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: (Buffer | string)[] = []
  send(data: Buffer | string) { this.sent.push(data) }
  close() { this.readyState = 3 }
}

class FakeFlux extends EventEmitter {
  closed = false
  send() {}
  close() {
    if (this.closed) return
    this.closed = true
    setImmediate(() => this.emit('close', 1000, ''))
  }
  endTurn(text: string) { this.emit('turn', { type: 'TurnInfo', event: 'EndOfTurn', turn_index: 0, transcript: text }) }
  // Like Flux: a turn starts once its first words are heard, and each event carries the turn so far.
  startTurn(text = 'Wait, what about') { this.emit('turn', { type: 'TurnInfo', event: 'StartOfTurn', turn_index: 1, transcript: text }) }
  update(text: string) { this.emit('turn', { type: 'TurnInfo', event: 'Update', turn_index: 1, transcript: text }) }
}

type Ask = (q: { question: string; context: string }) => Promise<SessionAnswer | null>

let meetings = 0

/**
 * A session whose brain hands every question to Sam's session, unless reply says otherwise. It has a
 * meeting key of its own, fakes for Recall and the minutes, and no consent line during the test.
 * spoken lists what Alex started to say, in order.
 */
function setup(opts: {
  ask?: Ask
  reply?: (latest: string, unanswered?: string) => BrainEvent[]
  speak?: (text: string, signal?: AbortSignal) => AsyncGenerator<Buffer>
  progressAfterMs?: number
  bridge?: SessionBridge
  /** What is posted in the chat, in order. */
  chat?: string[]
  /** A local test has no bot. */
  bot?: false
  /** SHARE_VIEWS is on. */
  viewWords?: boolean
}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  const spoken: string[] = []
  const reply = opts.reply ?? (latest => [{ kind: 'ask_session', question: latest }])
  const meetingKey = `handoff-${process.pid}-${++meetings}`
  const session = new MeetingSession(ws as any, { meetingKey, botId: opts.bot === false ? undefined : `bot-${meetingKey}`, platform: 'Zoom' }, {
    brain: { async *respond({ latest, unanswered }: { latest: string; unanswered?: string }) { yield* reply(latest, unanswered) } } as any,
    ...(opts.viewWords ? { viewWords: true } : {}),
    bridge: opts.bridge ?? ({ ask: opts.ask ?? (async () => ({ spoken: 'Here is the answer.' })), notify: () => {} } as any),
    brief: () => '',
    flux: () => flux as any,
    speak: async function* (text: string, signal?: AbortSignal) {
      spoken.push(text)
      if (opts.speak) yield* opts.speak(text, signal)
      else yield Buffer.from([0, 1])
    },
    recall: {
      sendChat: async (_bot: string, text: string) => void opts.chat?.push(text),
      leaveCall: async () => {},
      deleteMedia: async () => true,
      howBotEnded: async () => ({ kind: 'ended', sub_code: 'call_ended_by_host' }) as const,
    },
    writeMinutes: async () => Promise.reject(new Error('no minutes in these tests')),
    greetDelayMs: 60_000,
    progressAfterMs: opts.progressAfterMs,
  })
  return { ws, flux, spoken, session }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const settle = () => sleep(30)
/** Waits until something has happened, however slow the machine's timers are. What it waited for is asserted after. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(10)
}

/** An answer from Sam's session that comes when the test says so. */
function later() {
  let answer!: (a: SessionAnswer | null) => void
  const asked: string[] = []
  const ask: Ask = q => {
    asked.push(q.question)
    return new Promise(resolve => (answer = resolve))
  }
  return { ask, asked, answer: (a: SessionAnswer | null) => answer(a) }
}

test("the question reaches Sam's session before Alex has finished saying he is checking", async () => {
  let finish!: () => void
  const checking = new Promise<void>(r => (finish = r))
  const asked: string[] = []
  const { flux, spoken, session } = setup({
    ask: async q => (asked.push(q.question), { spoken: 'PR 9 was merged this morning.' }),
    speak: async function* (text) {
      if (text === CHECKING_LINES[0]) await checking
      yield Buffer.from([0, 1])
    },
  })
  flux.endTurn('Alex, what is the status of PR 9?')
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINES[0]], 'Alex is still saying he is checking...')
  assert.deepEqual(asked, ['Alex, what is the status of PR 9?'], '...and the question has already gone')
  finish()
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINES[0], 'PR 9 was merged this morning.'])
  session.transcript.delete()
})

test('Alex takes the checking lines in turn, starting with the first in every session', async () => {
  const first = setup({})
  for (let i = 0; i < CHECKING_LINES.length + 1; i++) {
    first.flux.endTurn(`Alex, can you check item ${i}?`)
    await settle()
  }
  assert.equal(new Set(CHECKING_LINES).size, CHECKING_LINES.length)
  assert.deepEqual(first.spoken.filter(t => CHECKING_LINES.includes(t)), [...CHECKING_LINES, CHECKING_LINES[0]])
  assert.equal(CHECKING_LINE, CHECKING_LINES[0])

  const second = setup({})
  second.flux.endTurn('Alex, can you check the rollout rules?')
  await settle()
  assert.deepEqual(second.spoken, [CHECKING_LINES[0], 'Here is the answer.'])
  first.session.transcript.delete()
  second.session.transcript.delete()
})

test('the next slow answer is told of in other words', async () => {
  const { flux, spoken, session } = setup({ ask: async () => new Promise<null>(r => setTimeout(() => r(null), 100)), progressAfterMs: 60 })
  for (const question of ['the rollout checks', 'the pricing model']) {
    const before = spoken.length
    flux.endTurn(`Alex, can you go deeper on ${question}?`)
    for (let i = 0; i < 100 && spoken.length < before + 3; i++) await sleep(10)
  }
  assert.deepEqual(spoken, [CHECKING_LINES[0], PROGRESS_LINES[0], SESSION_OFFLINE_LINE, CHECKING_LINES[1], PROGRESS_LINES[1], SESSION_OFFLINE_LINE])
  assert.equal(new Set(PROGRESS_LINES).size, 3)
  session.transcript.delete()
})

test('while the answer does not come, Alex says so again and again in other words, then gives the answer', async () => {
  const session = later()
  const { flux, spoken, session: s } = setup({ ask: session.ask, progressAfterMs: 20 })
  flux.endTurn('Alex, can you go deeper on the rollout checks?')
  await until(() => spoken.length === 5)
  assert.deepEqual(spoken, [CHECKING_LINES[0], ...PROGRESS_LINES, PROGRESS_LINES[0]])
  session.answer({ spoken: 'Here is more on the rollout checks.' })
  await until(() => spoken.at(-1) === 'Here is more on the rollout checks.')
  const said = spoken.length
  await sleep(100)
  assert.equal(spoken.length, said, 'the answer is the last of it')
  s.transcript.delete()
})

test('a quick answer gets no "still checking" line', async () => {
  const { flux, spoken, session } = setup({
    ask: async () => (await sleep(5), { spoken: 'PR 9 was merged.' }),
    progressAfterMs: 60,
  })
  flux.endTurn('Alex, is PR 9 merged?')
  await sleep(150)
  assert.deepEqual(spoken, [CHECKING_LINES[0], 'PR 9 was merged.'])
  session.transcript.delete()
})

test('no "still checking" line once a new question has stopped the turn that was waiting', async () => {
  const session = later()
  const { flux, spoken, session: s } = setup({
    ask: session.ask,
    reply: latest => (/skip that/.test(latest) ? [{ kind: 'say', text: 'Sure.' }] : [{ kind: 'ask_session', question: latest }]),
    progressAfterMs: 50,
  })
  flux.endTurn('Alex, can you go deeper on the rollout checks?')
  await sleep(10)
  // A new question stops the turn that was waiting, as "Alex, never mind." does (see session-safety.test.ts).
  flux.endTurn('Alex, can you skip that and tell us the timeline?')
  await sleep(150)
  assert.deepEqual(spoken, [CHECKING_LINES[0], 'Sure.'])
  session.answer({ spoken: 'Here is more on the rollout checks.' })
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINES[0], 'Sure.'], 'a late answer to a stopped turn is not spoken either')
  s.transcript.delete()
})

test('talked over while saying he is checking, Alex stops that line, goes on waiting, and says the answer', async () => {
  const session = later()
  const slow = async function* (_text: string, signal?: AbortSignal) {
    for (let i = 0; i < 20 && !signal?.aborted; i++) {
      yield Buffer.from([0, 0])
      await sleep(10)
    }
  }
  const { flux, ws, spoken, session: s } = setup({ ask: session.ask, speak: slow, progressAfterMs: 40 })
  flux.endTurn('Alex, can you go deeper on the rollout checks?')
  await sleep(25)
  flux.startTurn()
  await sleep(150)
  assert.equal(session.asked.length, 1, 'the question had already gone')
  assert.ok(ws.sent.some(d => typeof d === 'string' && JSON.parse(d).type === 'clear'))
  flux.endTurn('Okay, thanks.')
  await until(() => spoken.length === 2)
  assert.deepEqual(spoken, [CHECKING_LINES[0], PROGRESS_LINE])
  session.answer({ spoken: 'Here is more on the rollout checks.' })
  await until(() => spoken.length === 3) // the "still checking" line is said to its end first
  assert.deepEqual(spoken, [CHECKING_LINES[0], PROGRESS_LINE, 'Here is more on the rollout checks.'])
  s.transcript.delete()
})

test('no "still checking" line once the page has gone', async () => {
  const session = later()
  const { flux, spoken, session: s } = setup({ ask: session.ask, progressAfterMs: 40 })
  flux.endTurn('Alex, can you go deeper on the rollout checks?')
  await sleep(10)
  s.end()
  await sleep(120)
  session.answer({ spoken: 'Here is more on the rollout checks.' })
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINES[0]])
  s.transcript.delete()
})

test('with no session linked, Alex still says he is checking, then that he cannot reach the notes', async () => {
  const bridge = new SessionBridge({ transcript: () => '', postChat: async () => ({ ok: false }), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) })
  const { flux, spoken, session } = setup({ bridge, progressAfterMs: 20 })
  flux.endTurn('Alex, what is the status of PR 9?')
  await sleep(80)
  assert.deepEqual(spoken, [CHECKING_LINE, SESSION_OFFLINE_LINE])
  session.transcript.delete()
})

// --- The meeting moves on before Sam's session answers -----------------------------------------------

/**
 * The real bridge, wired to the live sessions as server.ts wires them (src/sessions.ts), with a linked
 * channel server. reply() answers the question it was sent and resolves with the bridge's acknowledgement,
 * which is what the reply tool tells Sam's session.
 */
function linkedBridge() {
  const sessions = new Set<MeetingSession>()
  const bridge = new SessionBridge({ ...sessionHandlers(sessions), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) })
  const channel = new FakeSocket()
  bridge.attach(channel as any)
  channel.emit('message', Buffer.from(JSON.stringify({ type: 'claim' })))
  const fromBridge = () => channel.sent.map(d => JSON.parse(String(d)))
  const reply = async (answer: SessionAnswer) => {
    const question = fromBridge().find(m => m.type === 'question')
    channel.emit('message', Buffer.from(JSON.stringify({ type: 'reply', id: question.id, request_id: 'r1', ...answer })))
    await settle()
    const { type: _type, request_id: _id, ...ack } = fromBridge().find(m => m.type === 'ack')
    return ack
  }
  return { bridge, sessions, reply }
}

/** Alex's voice, a piece every 10 ms for 200 ms, so he is still saying he is checking when the meeting moves on. */
const slowly = async function* (_text: string, signal?: AbortSignal) {
  for (let i = 0; i < 20 && !signal?.aborted; i++) {
    yield Buffer.from([0, 0])
    await sleep(10)
  }
}

const movedOn: [string, (s: ReturnType<typeof setup>, sessions: Set<MeetingSession>) => void, { kept: boolean; note?: string }][] = [
  ['someone says "Alex, never mind"', s => s.flux.endTurn('Alex, never mind.'), { kept: true }],
  ['someone asks Alex something else', s => s.flux.endTurn('Alex, what time is it?'), { kept: true }],
  ['someone asks Alex to leave', s => s.flux.endTurn('Alex, please leave.'), { kept: false, note: 'Alex has been asked to leave this meeting' }],
  [
    'the page goes',
    (s, sessions) => {
      s.ws.emit('close')
      sessions.delete(s.session) // as server.ts does when a page closes
    },
    { kept: false, note: 'Alex is no longer in that meeting' },
  ],
]

for (const [what, moveOn, outcome] of movedOn) {
  test(`when ${what} before Sam's session answers, Alex stops waiting at once, and the reply hears he will not say it`, async () => {
    const owner = linkedBridge()
    const s = setup({
      bridge: owner.bridge,
      speak: slowly,
      progressAfterMs: 60_000,
      reply: latest => (/time/.test(latest) ? [{ kind: 'say', text: 'It is ten past three.' }] : [{ kind: 'ask_session', question: latest }]),
    })
    owner.sessions.add(s.session)
    s.flux.endTurn('Alex, can you go deeper on the rollout checks?')
    await sleep(25) // the question has gone, and Alex is still saying he is checking
    moveOn(s, owner.sessions)
    await settle()
    const ack = await owner.reply({ spoken: 'Here is more on the rollout checks.' })
    assert.deepEqual(ack, { ok: false, late: true, why: 'stopped', ...outcome })
    await settle()
    assert.equal(s.spoken.includes('Here is more on the rollout checks.'), false, 'not said')
    s.session.transcript.delete()
  })
}

// --- A session that never answers -------------------------------------------------------------------------------------

/** The real bridge, waiting answerMs for a session that takes every question, wired to its live sessions as the service does. */
function silentSession(answerMs = 60) {
  const sessions = new Set<MeetingSession>()
  const bridge = new SessionBridge({ ...sessionHandlers(sessions), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) }, { answerMs })
  const channel = new FakeSocket()
  bridge.attach(channel as any)
  channel.emit('message', Buffer.from(JSON.stringify({ type: 'claim' })))
  let n = 0
  /** A reply to the first question, and what the bridge said of it. */
  const reply = async (answer: SessionAnswer & { more?: boolean }) => {
    const sent = () => channel.sent.map(d => JSON.parse(String(d)))
    const request_id = `r${++n}`
    channel.emit('message', Buffer.from(JSON.stringify({ type: 'reply', id: sent().find(m => m.type === 'question').id, request_id, ...answer })))
    await settle()
    return sent().find(m => m.request_id === request_id)
  }
  return { sessions, bridge, reply }
}

test("no answer in time: Alex says there is none yet and what the brief does say, and one that comes later goes to the chat with its question", async () => {
  const { sessions, bridge, reply } = silentSession()
  const asked: { latest: string; unanswered?: string }[] = []
  const chat: string[] = []
  const { flux, spoken, session } = setup({
    bridge,
    chat,
    reply: (latest, unanswered) => {
      asked.push({ latest, unanswered })
      return unanswered ? [{ kind: 'say', text: 'The pilot itself starts in March.' }, { kind: 'ask_session', question: 'again?' }] : [{ kind: 'ask_session', question: 'When does the pilot start?' }]
    },
  })
  sessions.add(session)
  flux.endTurn('Alex, when does the pilot start?')
  await until(() => spoken.length === 3)
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINE, NOT_YET_LINE, 'The pilot itself starts in March.'])
  assert.deepEqual(asked.map(a => a.unanswered), [undefined, 'When does the pilot start?'], 'and it is not handed over a second time')

  const first = await reply({ spoken: 'On the third of March.', more: true })
  assert.equal(first.posted, undefined, 'the rest is still to come')
  assert.deepEqual(chat, [])
  const { type: _t, request_id: _r, ...ack } = await reply({ spoken: 'At ten.', detail: 'Room 4.' })
  assert.deepEqual(ack, { ok: false, late: true, why: 'timeout', kept: true, posted: true })
  assert.deepEqual(chat, ['Re: When does the pilot start?\nOn the third of March. At ten.\n\nRoom 4.'], 'all of it, once')
  assert.equal(spoken.length, 3, 'and never said')
  session.transcript.delete()
})

test('an answer that comes late is not posted while Alex was asked to stay quiet, nor once the meeting moved on; both are kept', async () => {
  for (const [line, why] of [['Alex, stay quiet.', 'timeout'], ['Alex, never mind.', 'stopped']] as const) {
    const { sessions, bridge, reply } = silentSession(why === 'timeout' ? 40 : 5000)
    const chat: string[] = []
    const { flux, spoken, session } = setup({ bridge, chat })
    sessions.add(session)
    flux.endTurn('Alex, when does the pilot start?')
    await until(() => spoken.includes(why === 'timeout' ? NOT_YET_LINE : CHECKING_LINE))
    await settle()
    flux.endTurn(line)
    await settle()
    const before = chat.length
    const ack = await reply({ spoken: 'In March.' })
    assert.deepEqual([ack.why, ack.kept, ack.posted], [why, true, undefined])
    assert.equal(chat.length, before, line)
    session.transcript.delete()
  }
})

test('after "I\'ll post it in the chat if it comes", "never mind" takes that back, and "that\'s okay" does not', async () => {
  for (const [line, posted] of [['Alex, never mind.', false], ["Alex, that's okay.", true]] as const) {
    const { sessions, bridge, reply } = silentSession(40)
    const chat: string[] = []
    const { flux, spoken, session } = setup({ bridge, chat, reply: (latest, unanswered) => (unanswered ? [] : [{ kind: 'ask_session', question: latest }]) })
    sessions.add(session)
    flux.endTurn('Alex, when does the pilot start?')
    await until(() => spoken.includes(NOT_YET_LINE))
    await settle()
    flux.endTurn(line)
    await settle()
    const ack = await reply({ spoken: 'In March.' })
    assert.deepEqual([ack.why, ack.kept, ack.posted], ['timeout', true, posted || undefined], line)
    assert.equal(chat.length, posted ? 1 : 0, line)
    session.transcript.delete()
  }
})

test('"answer in the chat" after "I don\'t have that answer yet" asks nothing again: the answer goes there when it comes', async () => {
  const { sessions, bridge, reply } = silentSession(40)
  const chat: string[] = []
  const asked: string[] = []
  const { flux, spoken, session } = setup({
    bridge,
    chat,
    speak: async function* () { yield Buffer.alloc(16_000) },
    reply: (latest, unanswered) => {
      if (!unanswered) asked.push(latest)
      return unanswered ? [] : [{ kind: 'ask_session', question: latest }]
    },
  })
  sessions.add(session)
  flux.endTurn('Alex, when does the pilot start?')
  await until(() => spoken.includes(NOT_YET_LINE))
  flux.endTurn('Alex, answer in the chat.')
  await settle()
  const before = chat.length
  assert.equal((await reply({ spoken: 'In March.' })).posted, true)
  assert.deepEqual(chat.slice(before), ['Re: Alex, when does the pilot start?\nIn March.'])
  assert.equal(asked.length, 1)
  session.transcript.delete()
})

test('what the brief says meanwhile starts over nobody, and is not said once they have talked on', async () => {
  for (const [said, spokenAfter] of [['Okay, thanks.', true], ['We could ask Priya about the pilot dates instead', false]] as const) {
    const { sessions, bridge } = silentSession(40)
    const s = setup({
      bridge,
      reply: (latest, unanswered) => (unanswered ? [{ kind: 'say', text: 'The pilot itself starts in March.' }, { kind: 'say', text: 'It runs for two weeks.' }] : [{ kind: 'ask_session', question: latest }]),
    })
    const { flux, spoken, session } = s
    sessions.add(session)
    // Claude takes a while over it: long enough for someone to start talking.
    const brain = (session as any).deps.brain
    const respond = brain.respond
    brain.respond = async function* (i: any) {
      if (i.unanswered) await sleep(120)
      yield* respond.call(brain, i)
    }
    flux.endTurn('Alex, when does the pilot start?')
    await until(() => spoken.includes(NOT_YET_LINE))
    await sleep(40)
    // Its voice may be made meanwhile: what counts is what goes out to the page.
    const sound = () => s.ws.sent.filter(d => typeof d !== 'string').length
    const before = sound()
    flux.startTurn(said.split(' ').slice(0, 2).join(' '))
    await sleep(200)
    assert.equal(sound(), before, 'not while they talk')
    flux.endTurn(said)
    await sleep(100)
    assert.equal(sound() > before, spokenAfter, said)
    session.transcript.delete()
  }
})

test('what the brief says is left out when they moved on while Alex waited; and a question in it that nobody heard waits for no reply', async () => {
  const { sessions, bridge } = silentSession(150)
  const { flux, spoken, session } = setup({
    bridge,
    reply: (latest, unanswered) => (unanswered ? [{ kind: 'say', text: 'The pilot itself starts in March.' }] : [{ kind: 'ask_session', question: latest }]),
  })
  sessions.add(session)
  flux.endTurn('Alex, when does the pilot start?')
  await until(() => spoken.includes(CHECKING_LINE))
  await settle()
  flux.endTurn("Let's come back to that later and talk about hiring first.")
  flux.endTurn('We have three open roles in the design team.')
  await until(() => spoken.includes(NOT_YET_LINE))
  await sleep(60)
  assert.deepEqual(spoken, [CHECKING_LINE, NOT_YET_LINE])
  session.transcript.delete()

  const asked: string[] = []
  const t = silentSession(40)
  const s = setup({
    bridge: t.bridge,
    reply: (latest, unanswered) => {
      if (!unanswered) asked.push(latest)
      return unanswered ? [{ kind: 'say', text: "Do you want last year's date?" }] : [{ kind: 'ask_session', question: latest }]
    },
  })
  t.sessions.add(s.session)
  const brain = (s.session as any).deps.brain
  const respond = brain.respond
  brain.respond = async function* (i: any) {
    if (i.unanswered) await sleep(120)
    yield* respond.call(brain, i)
  }
  s.flux.endTurn('Alex, when does the pilot start?')
  await until(() => s.spoken.includes(NOT_YET_LINE))
  await sleep(40)
  s.flux.startTurn('So the hiring')
  await sleep(200)
  s.flux.endTurn('So the hiring plan needs three more people by June.')
  await sleep(60)
  s.flux.endTurn('And who is going to interview them?')
  await sleep(60)
  assert.deepEqual(asked, ['Alex, when does the pilot start?'])
  s.session.transcript.delete()
})

test('"never mind" takes the promised post back for that question alone, all parts of it, and not for the same question asked again', async () => {
  const sessions = new Set<MeetingSession>()
  const bridge = new SessionBridge({ ...sessionHandlers(sessions), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) }, { answerMs: 40, partWaitMs: 40 })
  const channel = new FakeSocket()
  bridge.attach(channel as any)
  channel.emit('message', Buffer.from(JSON.stringify({ type: 'claim' })))
  const ids = () => channel.sent.map(d => JSON.parse(String(d))).filter(m => m.type === 'question').map(m => m.id)
  const chat: string[] = []
  const { flux, spoken, session } = setup({ bridge, chat, reply: (latest, unanswered) => (unanswered ? [] : [{ kind: 'ask_session', question: latest }]) })
  sessions.add(session)
  const promised = (n: number) => until(() => spoken.filter(l => l === NOT_YET_LINE).length === n)
  flux.endTurn('Alex, when does the pilot start?')
  await promised(1)
  await settle()
  flux.endTurn('Alex, never mind.')
  await settle()
  const part = (id: string, spoken: string, more: boolean) => channel.emit('message', Buffer.from(JSON.stringify({ type: 'reply', id, spoken, more })))
  part(ids()[0], 'In March.', true)
  await sleep(100) // longer than it waits for a next part
  part(ids()[0], 'On the third.', false)
  await settle()
  assert.deepEqual(chat, [])
  flux.endTurn('Alex, when does the pilot start?')
  await promised(2)
  await settle()
  part(ids()[1], 'On 3 March.', false)
  await settle()
  assert.deepEqual(chat, ['Re: Alex, when does the pilot start?\nOn 3 March.'])
  session.transcript.delete()
})

test('a question typed in the chat: its promised answer comes there though Alex is quiet, and "never mind", typed or said, takes it back', async () => {
  const typed = (session: MeetingSession, text: string, pid = 7) => session.chatMessage({ pid, name: 'Priya', text, toEveryone: true, botId: 'bot-1' })
  for (const [how, posted] of [['quiet', true], ['typed', false], ['someone else', true], ['aloud, typed', false], ['chat mode', false]] as const) {
    const { sessions, bridge, reply } = silentSession(40)
    const chat: string[] = []
    const { flux, spoken, session } = setup({ bridge, chat, reply: (latest, unanswered) => (unanswered ? [] : [{ kind: 'ask_session', question: latest }]) })
    sessions.add(session)
    if (how === 'quiet') flux.endTurn('Alex, stay quiet.')
    if (how === 'chat mode') flux.endTurn('Alex, answer in the chat.')
    await settle()
    if (how === 'aloud, typed' || how === 'chat mode') flux.endTurn('Alex, when does the pilot start?')
    else typed(session, 'Alex, when does the pilot start?')
    await until(() => [...chat, ...spoken].some(l => l.includes(NOT_YET_LINE)))
    await settle()
    if (how === 'typed' || how === 'aloud, typed') typed(session, 'Alex, never mind')
    if (how === 'someone else') typed(session, 'Alex, never mind', 8)
    if (how === 'chat mode') flux.endTurn('Alex, never mind.')
    await settle()
    const before = chat.length
    const ack = await reply({ spoken: 'In March.' })
    assert.deepEqual([ack.kept, ack.posted], [true, posted || undefined], how)
    assert.equal(chat.length - before, posted ? 1 : 0, how)
    session.transcript.delete()
  }
})

test('with SHARE_VIEWS on, "never mind" beside "only speak when asked" takes the promised answer back too', async () => {
  for (const [line, how, posted] of [['Alex, never mind. Only speak when asked.', 'said', false], ['Alex, never mind. Only speak when asked.', 'typed', false], ['Alex, only speak when asked.', 'said', true]] as const) {
    const { sessions, bridge, reply } = silentSession(40)
    const chat: string[] = []
    const { flux, spoken, session } = setup({ bridge, chat, viewWords: true, reply: (latest, unanswered) => (unanswered ? [] : [{ kind: 'ask_session', question: latest }]) })
    sessions.add(session)
    flux.endTurn('Alex, when does the pilot start?')
    await until(() => spoken.includes(NOT_YET_LINE))
    await settle()
    if (how === 'typed') session.chatMessage({ pid: 7, name: 'Priya', text: line, toEveryone: true, botId: 'bot-1' })
    else flux.endTurn(line)
    await settle()
    await reply({ spoken: 'In March.' })
    assert.equal(chat.some(post => post.includes('In March.')), posted, `${how}: ${line}`)
    session.transcript.delete()
  }
})

test('with no bot there is no chat to post in: Alex says it cannot reach the notes, and promises nothing', async () => {
  const { bridge } = silentSession(40)
  const { flux, spoken, session } = setup({ bridge, bot: false })
  flux.endTurn('Alex, when does the pilot start?')
  await until(() => spoken.length === 2)
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINE, SESSION_OFFLINE_LINE])
  session.transcript.delete()
})

// --- A session that can only take questions through its meeting-assistant (Codex; OpenCode before it knows the owner's
// session) ------------------------------------------------------------------------------------------------------------

/** The real bridge, with one linked channel that can't be sent questions. taking: whether its meeting-assistant is. */
function pullOnlyBridge(taking: boolean) {
  const bridge = new SessionBridge({ ...sessionHandlers(new Set()), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) })
  const channel = new FakeSocket()
  bridge.attach(channel as any)
  channel.emit('message', Buffer.from(JSON.stringify({ type: 'hello', can_push: false })))
  const questions: string[] = []
  channel.send = (data: Buffer | string) => {
    const msg = JSON.parse(String(data))
    if (msg.type !== 'question') return
    questions.push(msg.id)
    // As the channel does: no meeting-assistant taking questions, and it can't be sent one, so it says so at once.
    if (!taking) setImmediate(() => channel.emit('message', Buffer.from(JSON.stringify({ type: 'no_taker', id: msg.id }))))
  }
  const reply = (spoken: string) => channel.emit('message', Buffer.from(JSON.stringify({ type: 'reply', id: questions.at(-1), request_id: 'r1', spoken })))
  return { bridge, questions, reply }
}

test("when no session can take the question, Alex says at once that he can't reach the notes, and never that he is checking", async () => {
  const { bridge, questions } = pullOnlyBridge(false)
  const { flux, spoken, session } = setup({ bridge, progressAfterMs: 60_000 })
  flux.endTurn('Alex, what is the status of PR 9?')
  await sleep(400)
  assert.equal(questions.length, 1, 'the question went to the session first')
  assert.deepEqual(spoken, [SESSION_OFFLINE_LINE])
  session.transcript.delete()
})

test('when its meeting-assistant is taking the questions, Alex still says he is checking, then its answer', async () => {
  const { bridge, questions, reply } = pullOnlyBridge(true)
  const { flux, spoken, session } = setup({ bridge, progressAfterMs: 60_000 })
  flux.endTurn('Alex, what is the status of PR 9?')
  await sleep(400)
  assert.equal(questions.length, 1)
  assert.deepEqual(spoken, [CHECKING_LINE])
  reply('PR 9 was merged this morning.')
  await settle()
  assert.deepEqual(spoken, [CHECKING_LINE, 'PR 9 was merged this morning.'])
  session.transcript.delete()
})
