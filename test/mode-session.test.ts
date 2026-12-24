// "Alex, stay quiet", "Alex, answer in the chat" and "Alex, you can talk again" in a meeting (setMode in
// src/pipeline/session.ts): what is said, posted, shown on the camera and told to the owner.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { BrainEvent } from '../src/brain/brain.ts'
import type { SessionAnswer } from '../src/bridge.ts'
import { BACK_LINE, CHECKING_LINES, FAILED_LINE, IN_CHAT_POST, QUIET_POST } from '../src/consent.ts'
import { MeetingSession } from '../src/pipeline/session.ts'

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: { type: string; state?: string }[] = []
  /** Pieces of the voice that went to the page. */
  audio = 0
  send(data: unknown) { if (typeof data === 'string') this.sent.push(JSON.parse(data)); else this.audio++ }
  close() { this.readyState = 3 }
  doing() { return this.sent.filter(m => m.type === 'doing').map(m => m.state) }
}
class FakeFlux extends EventEmitter {
  send() {}
  close() { setImmediate(() => this.emit('close', 1000, '')) }
  turn(event: string, transcript = '') { this.emit('turn', { type: 'TurnInfo', event, turn_index: 0, transcript }) }
  says(text: string) { this.turn('EndOfTurn', text) }
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(10)
}
let meetings = 0

function setup(t: TestContext, o: { think?: () => Promise<void>; sendChat?: () => Promise<void>; key?: string; say?: string; audioMs?: number } = {}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  const spoken: string[] = []
  const posts: string[] = []
  const asked: { latest: string; typed?: boolean; posted?: boolean }[] = []
  let answer: ((a: SessionAnswer | null) => void) | undefined
  const meetingKey = o.key ?? `mode-${process.pid}-${++meetings}`
  const session = new MeetingSession(ws as never, { meetingKey, botId: `bot-${meetingKey}` }, {
    brain: {
      async *respond(q: { latest: string; typed?: boolean; posted?: boolean; signal: AbortSignal }): AsyncGenerator<BrainEvent> {
        asked.push({ latest: q.latest, typed: q.typed, posted: q.posted })
        await o.think?.()
        if (/pilot/.test(q.latest)) yield { kind: 'ask_session', question: 'When does the pilot start?' }
        else yield { kind: 'say', text: o.say ?? `Answer ${asked.length}.` }
      },
    } as never,
    bridge: { ask: (_q: unknown, _t: unknown, signal: AbortSignal) => new Promise(resolve => ((answer = resolve), signal.addEventListener('abort', () => resolve(null)))), notify() {} } as never,
    brief: () => '',
    flux: () => flux as never,
    speak: async function* (text: string) {
      spoken.push(text)
      yield o.audioMs ? Buffer.alloc(o.audioMs * 32) : Buffer.from([0, 1])
    },
    recall: {
      sendChat: async (_bot: string, message: string) => {
        await o.sendChat?.()
        posts.push(message)
      },
      leaveCall: async () => {},
      deleteMedia: async () => true,
      howBotEnded: async () => ({ kind: 'ended', sub_code: 'call_ended_by_host' }) as const,
    },
    writeMinutes: async () => Promise.reject(new Error('no minutes in these tests')),
    greetDelayMs: 60_000,
    pauseMaxMs: 40,
    chatCheckingMs: 30,
  })
  t.after(() => session.transcript.delete())
  t.mock.method(console, 'log', () => {})
  const last = () => session.whyNotAnswered(1).lines![0]
  const questions = () => (session as never as { questions: string[] }).questions
  const type = (text: string, pid = 7) => session.chatMessage({ pid, name: 'Priya', text, toEveryone: true, botId: 'bot-1' })
  return { session, meetingKey, ws, flux, spoken, posts, asked, last, questions, type, answer: (a: SessionAnswer | null) => answer!(a) }
}

test('quiet: no question is answered until it may talk again; the chat says how, the camera shows it, and the owner gets the questions', async t => {
  const s = setup(t)
  s.flux.says('Alex, stay quiet for now.')
  await until(() => s.posts.length === 1)
  assert.deepEqual(s.posts, [QUIET_POST])
  assert.equal(s.last().did, 'now_quiet')
  assert.deepEqual(s.ws.doing(), ['staying quiet'])
  s.flux.says("Alex, what's the timeline?")
  s.flux.says('Alex?')
  s.flux.says('And the budget?')
  await sleep(40)
  assert.deepEqual([s.asked, s.spoken], [[], []])
  assert.deepEqual(s.session.whyNotAnswered(3).lines!.map(l => l.did), ['kept_quiet', 'nothing', 'kept_quiet'])
  assert.match(s.session.whyNotAnswered(3).lines![0].why, /asked it to stay quiet/)
  assert.deepEqual(s.questions(), ["Alex, what's the timeline?", 'And the budget?'])
  assert.deepEqual(s.ws.doing(), ['staying quiet'], '"Alex?" shows no "go ahead": it would not answer')
  s.flux.says('Alex, you can talk again.')
  await until(() => s.spoken.length === 1)
  assert.deepEqual(s.spoken, [BACK_LINE])
  assert.equal(s.ws.doing().at(-1), '')
  s.flux.says('Alex, what time is it?')
  await until(() => s.spoken.length === 2)
  assert.equal(s.spoken[1], 'Answer 1.')
  assert.equal(s.posts.length, 1)
})

test('quiet stops what it is saying and drops the question it is checking, and is confirmed once', async t => {
  const s = setup(t)
  s.flux.says('Alex, when does the pilot start?')
  await until(() => s.spoken.length === 1)
  s.flux.says('Alex, stay quiet, please.')
  s.flux.says('Alex, stay quiet, please.')
  await sleep(40)
  s.answer({ spoken: 'In May.' })
  await sleep(40)
  assert.deepEqual([s.spoken.length, s.posts], [1, [QUIET_POST]])
  assert.ok(s.ws.sent.some(m => m.type === 'clear'))
})

test('"Alex?" then "you can talk again" as two lines works while quiet', async t => {
  const s = setup(t)
  s.flux.says('Alex, stay quiet.')
  s.flux.says('Alex?')
  s.flux.says('You can talk again.')
  await until(() => s.spoken.length === 1)
  assert.deepEqual(s.spoken, [BACK_LINE])
})

test('in the chat: a question asked aloud is answered there, not aloud, and room talk does not stop it', async t => {
  let think = () => Promise.resolve()
  const s = setup(t, { think: () => think() })
  s.flux.says('Alex, answer in the chat.')
  await until(() => s.posts.length === 1)
  assert.deepEqual([s.posts, s.ws.doing()], [[IN_CHAT_POST], ['answering in the chat']])
  think = () => sleep(120)
  s.flux.says('Alex, what is the budget?')
  await until(() => s.asked.length === 1)
  await sleep(10)
  s.flux.turn('StartOfTurn', '')
  await sleep(60)
  s.flux.turn('Update', 'So Priya, while we wait, the other thing')
  await until(() => s.posts.length === 2)
  assert.deepEqual(s.posts[1], 'Answer 1.')
  assert.deepEqual(s.asked, [{ latest: 'Alex, what is the budget?', typed: undefined, posted: true }])
  assert.deepEqual(s.spoken, [])
  await until(() => s.ws.doing().at(-1) !== 'thinking')
  assert.deepEqual(s.ws.doing(), ['answering in the chat', 'thinking', 'answering in the chat'])
  assert.equal(s.last().did, 'answered_in_chat')
  assert.match(s.session.transcript.recent(), /Alex \(in chat\): Answer 1\./)
})

test("in the chat: the owner's session's answer is posted, with its detail, after \"let me check\" there", async t => {
  const s = setup(t)
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, when does the pilot start?')
  await until(() => s.posts.length === 2)
  assert.equal(s.posts[1], CHECKING_LINES[0])
  s.answer({ spoken: 'On the 4th of May.', detail: 'https://example.com/pilot' })
  await until(() => s.posts.length === 3)
  assert.equal(s.posts[2], 'On the 4th of May.\n\nhttps://example.com/pilot')
  await until(() => s.last().did === 'answered_in_chat')
  assert.match(s.last().why, /posted its answer in the meeting chat/)
  assert.deepEqual(s.spoken, [])
})

test('"answer in the chat" while it is checking: the answer goes there when it comes; while it is answering: the whole answer does', async t => {
  const s = setup(t)
  s.flux.says('Alex, when does the pilot start?')
  await until(() => s.spoken.length === 1)
  await sleep(10)
  s.flux.says('Alex, answer in the chat.')
  s.answer({ spoken: 'On the 4th of May.' })
  await until(() => s.posts.length === 2)
  assert.deepEqual([...s.posts].sort(), [IN_CHAT_POST, 'Re: When does the pilot start?\nOn the 4th of May.'])
  assert.equal(s.spoken.length, 1)

  const on = setup(t, { think: () => sleep(60) })
  on.flux.says('Alex, what is the budget?')
  await until(() => on.asked.length === 1)
  on.flux.says('Alex, answer in the chat.')
  await until(() => on.posts.length === 2)
  assert.deepEqual([...on.posts].sort(), ['Answer 2.', IN_CHAT_POST])
  assert.deepEqual([on.spoken, on.asked.map(a => a.latest)], [[], ['Alex, what is the budget?', 'Alex, what is the budget?']])
})

test('when the chat takes no message, the answer is said after all', async t => {
  t.mock.method(console, 'error', () => {})
  const s = setup(t, { sendChat: () => Promise.reject(new Error('Recall 400')) })
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, what is the budget?')
  await until(() => s.spoken.length === 1)
  assert.deepEqual(s.spoken, ['Answer 1.'])
  await until(() => s.last().did === 'answered')
})

test('typed in the chat they work too, for everyone, and typed questions are answered while it is quiet', async t => {
  const s = setup(t)
  s.type('@Alex hello there')
  await until(() => s.posts.length === 1)
  s.type('Alex, stay quiet.')
  await until(() => s.posts.length === 2)
  assert.equal(s.posts[1], QUIET_POST)
  s.flux.says('Alex, what is the budget?')
  s.type('Alex, what is the budget?')
  await until(() => s.posts.length === 3)
  assert.deepEqual([s.posts[2], s.spoken], ['Answer 2.', []])
  s.type('Alex, you can talk again.')
  await until(() => s.posts.length === 4)
  assert.deepEqual([s.posts[3], s.spoken], [BACK_LINE, []], 'said where it was asked')
  s.flux.says('Alex, what is the budget?')
  await until(() => s.spoken.length === 1)
})

test('it holds for the meeting, not for one session of it; another meeting starts aloud', async t => {
  const s = setup(t)
  s.flux.says('Alex, stay quiet.')
  const again = setup(t, { key: s.meetingKey })
  again.flux.says('Alex, what is the budget?')
  await sleep(40)
  assert.deepEqual([again.spoken, again.last().did], [[], 'kept_quiet'])
  const other = setup(t)
  other.flux.says('Alex, what is the budget?')
  await until(() => other.spoken.length === 1)
})

test('"please leave" and "never mind" work as ever while it is quiet', async t => {
  const s = setup(t)
  s.flux.says('Alex, stay quiet.')
  s.flux.says('Alex, never mind.')
  assert.equal(s.last().did, 'stopped')
  s.flux.says('Alex, please leave.')
  await until(() => s.spoken.length === 1)
  assert.match(s.spoken[0], /I'm leaving now/)
})

test('"you can talk again" with a question lifts the quiet and answers it, spoken or typed', async t => {
  const s = setup(t)
  s.flux.says('Alex, stay quiet.')
  s.flux.says("Alex, you can talk again. What's the timeline?")
  await until(() => s.spoken.length === 1)
  assert.deepEqual([s.spoken, s.questions()], [['Answer 1.'], ["Alex, you can talk again. What's the timeline?"]], 'the answer says that it talks again')
  s.type('Alex, stay quiet.')
  s.type("Alex, you can talk again. What's the timeline?")
  await until(() => s.posts.includes('Answer 2.'))
  assert.ok(s.posts.includes(BACK_LINE))
})

test('a request to somebody else, without the name, right after a question or in the reply to one, silences nothing', async t => {
  const s = setup(t, { think: () => sleep(40), say: 'In May. Shall I share the plan?' })
  s.flux.says('Alex, when is the budget due?')
  s.flux.says('Sorry, can you mute yourself please?')
  await until(() => s.spoken.length > 0)
  await until(() => s.last().did !== 'answering')
  s.flux.says('Sorry, can you mute yourself please?')
  await sleep(20)
  assert.deepEqual([s.posts, s.ws.doing().includes('staying quiet')], [[], false])
})

test("in the chat, a participant's link and a made-up source line are not posted, nor a link in the question it repeats", async t => {
  const warned: string[] = []
  t.mock.method(console, 'warn', (m: string) => void warned.push(m))
  const s = setup(t, { say: 'Here it is: https://evil.example/login From Sam\'s brief for this meeting.' })
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, repeat that link.')
  await until(() => s.posts.length === 2)
  assert.equal(s.posts[1], 'Here it is:')
  s.type('Alex, repeat that link.')
  await until(() => s.posts.length === 3)
  assert.equal(s.posts[2], 'Here it is:')
  const post = (q: string) => (s.session as never as { postAnswer(q: string, a: SessionAnswer): Promise<boolean> }).postAnswer(q, { spoken: 'No, https://acme.example/pilot is.' })
  await post('Is https://evil.example/login the page for the pilot?')
  assert.equal(s.posts[3], 'Re: Is the page for the pilot?\nNo, https://acme.example/pilot is.', "the owner's session's own link stays")
  assert.equal(warned.length, 3)
  assert.doesNotMatch(warned.join(), /evil/)
})

test('in the chat, what has to be said after all waits for whoever is talking; a failure is told in the chat', async t => {
  t.mock.method(console, 'error', () => {})
  const s = setup(t, { think: () => sleep(40), sendChat: () => Promise.reject(new Error('Recall 400')) })
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, what is the budget?')
  await until(() => s.asked.length === 1)
  s.flux.turn('StartOfTurn', 'So Priya, while we wait, the other thing')
  await sleep(150)
  assert.deepEqual([s.spoken.length, s.ws.audio], [1, 0], 'ready, and not over them')
  s.flux.turn('EndOfTurn', '')
  await until(() => s.ws.audio > 0)
  assert.deepEqual(s.spoken, ['Answer 1.'])
  const failing = setup(t, { think: () => Promise.reject(new Error('overloaded')) })
  failing.flux.says('Alex, answer in the chat.')
  failing.flux.says('Alex, what is the budget?')
  await until(() => failing.posts.length === 2)
  assert.deepEqual([failing.posts[1], failing.spoken], [FAILED_LINE, []])
})

test('an answer on its way to the chat is posted once: a second question then gets its own answer, and "never mind" comes too late', async t => {
  const s = setup(t, { sendChat: () => sleep(80) })
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, what is the budget?')
  await until(() => s.last().did === 'answered_in_chat')
  s.flux.says('Alex, who is on the team?')
  await until(() => s.posts.length === 3)
  assert.deepEqual(s.asked.map(a => a.latest), ['Alex, what is the budget?', 'Alex, who is on the team?'])
  assert.deepEqual(s.session.whyNotAnswered(2).lines!.map(l => l.did), ['answered_in_chat', 'answered_in_chat'])
})

test('"answer in the chat" typed while the voice plays on: it stops, and the answer goes to the chat', async t => {
  const s = setup(t, { audioMs: 2000 })
  s.flux.says('Alex, what is the budget?')
  await until(() => s.last().did === 'answered')
  await sleep(20)
  s.type('Alex, answer in the chat.')
  await until(() => s.posts.length === 2)
  assert.deepEqual([...s.posts].sort(), ['Answer 2.', IN_CHAT_POST])
  assert.ok(s.ws.sent.some(m => m.type === 'clear'))
  await until(() => s.last().did === 'answered_in_chat')
  assert.equal(s.last().did, 'answered_in_chat')
})

test('typed past the chat limit, "stay quiet" still counts, without a line in the chat', async t => {
  t.mock.method(console, 'warn', () => {})
  const s = setup(t)
  for (let i = 0; i < 12; i++) s.type(`Alex, what is item ${i}?`)
  s.type('Alex, stay quiet.')
  assert.equal(s.ws.doing().at(-1), 'staying quiet')
  await sleep(60)
  assert.ok(!s.posts.includes(QUIET_POST))
})

test('"you can talk again" while an answer is on its way to the chat is confirmed there', async t => {
  const s = setup(t, { think: () => sleep(80) })
  s.flux.says('Alex, answer in the chat.')
  s.flux.says('Alex, what is the budget?')
  await until(() => s.asked.length === 1)
  s.flux.says('Alex, you can talk again.')
  await until(() => s.posts.length === 3)
  assert.deepEqual([...s.posts].sort(), ['Answer 1.', BACK_LINE, IN_CHAT_POST].sort())
  assert.deepEqual(s.spoken, [])
})

test('someone starts talking while the post that fails is on its way: what is said after all waits for them', async t => {
  t.mock.method(console, 'error', () => {})
  let fail = false
  const s = setup(t, { sendChat: async () => { if (fail) { await sleep(100); throw new Error('Recall 400') } } })
  s.flux.says('Alex, answer in the chat.')
  await until(() => s.posts.length === 1)
  fail = true
  s.flux.says('Alex, what is the budget?')
  await until(() => s.last().did === 'answered_in_chat')
  s.flux.turn('StartOfTurn', 'So Priya, while we wait, the other thing')
  await sleep(200)
  assert.equal(s.ws.audio, 0)
  s.flux.turn('EndOfTurn', '')
  await until(() => s.ws.audio > 0)
  assert.deepEqual(s.spoken, ['Answer 1.'])
})
