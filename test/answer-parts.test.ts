// An answer the owner's session sends in parts (reply's more): Alex starts to speak with the first, while the session
// still writes the rest (sayAnswer in src/pipeline/session.ts). The link's side of it is in test/bridge.test.ts.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { BrainEvent, Wanted } from '../src/brain/brain.ts'
import type { SessionAnswer } from '../src/bridge.ts'
import { MeetingSession } from '../src/pipeline/session.ts'

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: (Buffer | string)[] = []
  send(data: Buffer | string) { this.sent.push(data) }
  close() { this.readyState = 3 }
}
class FakeFlux extends EventEmitter {
  send() {}
  close() { setImmediate(() => this.emit('close', 1000, '')) }
  turn(event: string, transcript = '') { this.emit('turn', { type: 'TurnInfo', event, turn_index: 0, transcript }) }
  says(text: string) { this.turn('EndOfTurn', text) }
}
type Look = { question: string; answer: string; since: readonly string[] }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (done: () => boolean, what = 'it') => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(10)
  assert.ok(done(), `waited for ${what}`)
}
let meetings = 0

/** ms of audio per line said: 0 for one the page has played at once. */
function setup(t: TestContext, o: { wanted?: (look: Look) => Wanted; audioMs?: number; sendChat?: () => Promise<void>; delay?: (line: string) => number; fails?: (line: string) => boolean; time?: string } = {}) {
  const flux = new FakeFlux()
  const ws = new FakeSocket()
  const spoken: string[] = []
  const posts: string[] = []
  const looks: Look[] = []
  const asked: { latest: string; additions: string }[] = []
  const voiced: string[] = []
  // As the bridge does it: each part has the next, until the last. The turn that asked stops only the wait for the first.
  let resolve!: (part: SessionAnswer | null) => void
  let signal!: AbortSignal
  const wait = () => new Promise<SessionAnswer | null>(r => (resolve = r))
  const part = (spoken: string, more = false, detail?: string) => {
    const now = resolve
    now({ spoken, ...(detail ? { detail } : {}), ...(more ? { next: wait() } : {}) })
  }
  const meetingKey = `answer-parts-${process.pid}-${++meetings}`
  const session = new MeetingSession(ws as never, { meetingKey, botId: `bot-${meetingKey}` }, {
    brain: {
      async *respond({ latest, additions }: { latest: string; additions: string }): AsyncGenerator<BrainEvent> {
        asked.push({ latest, additions })
        if (/time is it/.test(latest)) yield { kind: 'say', text: o.time ?? 'Ten past three.' }
        else if (additions) yield { kind: 'say', text: 'As I have it now.' }
        else yield { kind: 'ask_session', question: 'When does the pilot start?' }
      },
      stillWanted: async (look: Look) => (looks.push(look), o.wanted?.(look) ?? 'aloud'),
    } as never,
    bridge: {
      ask: (_q: object, _ms: number | undefined, turn: AbortSignal) => {
        signal = turn
        const first = wait()
        const give = resolve
        turn.addEventListener('abort', () => give(null))
        return first
      },
      notify() {},
    } as never,
    brief: () => '',
    flux: () => flux as never,
    speak: async function* (text: string) {
      voiced.push(text)
      await sleep(o.delay?.(text) ?? 0)
      if (o.fails?.(text)) throw new Error('ElevenLabs 500')
      spoken.push(text)
      yield Buffer.alloc(Math.max(2, (o.audioMs ?? 0) * 32))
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
    progressAfterMs: 60_000,
    chatCheckingMs: 60_000,
  } as never)
  t.after(() => session.transcript.delete())
  const did = () => session.whyNotAnswered(50).lines!.map(l => l.did)
  const kept = () => (session as never as { additions: { text(): string } }).additions.text()
  /** Asks, and once "let me check" is over, answers with the first part. */
  const begin = async (first = 'It starts on the 4th of May.', detail?: string) => {
    flux.says('Alex, when does the pilot start?')
    await until(() => spoken.length === 1, 'the checking line')
    await sleep(10)
    part(first, true, detail)
    await until(() => spoken.includes(first), 'the first part')
    await sleep(20)
  }
  const doing = () => ws.sent.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m)).filter(m => m.type === 'doing').at(-1)?.state
  return { session, flux, ws, asked, voiced, spoken, posts, looks, did, kept, part, begin, doing, stopped: () => signal.aborted, mode: (session as never as { records: { mode: string } }).records }
}

test('Alex says the first part while the rest is still to come, then the rest, with the detail in the chat last', async t => {
  const s = setup(t)
  await s.begin()
  assert.deepEqual(s.spoken.slice(1), ['It starts on the 4th of May.'])
  assert.deepEqual(s.posts, [])
  assert.equal(s.doing(), 'thinking', 'the page shows that there is more')
  s.part('It runs for two weeks.', true)
  await until(() => s.spoken.length === 3)
  s.part('', false, 'Kick-off at 10, in the Acme office.')
  await until(() => s.posts.length === 1)
  await until(() => s.doing() !== 'thinking')
  assert.deepEqual(s.spoken.slice(1), ['It starts on the 4th of May.', 'It runs for two weeks.'], 'nothing is said for an empty part')
  assert.deepEqual(s.posts, ['Kick-off at 10, in the Acme office.'])
  assert.deepEqual(s.looks, [], 'the room waited: Claude is not asked')
  assert.equal(s.did()[0], 'session_answered')
  // Every part is kept, so a follow-up is answered at once.
  for (const words of [/4th of May/, /two weeks/, /Acme office/]) assert.match(s.kept(), words)
})

test('no more comes: what was said stands, and Alex goes on as before', async t => {
  const s = setup(t)
  await s.begin('Shall I give the dates?')
  s.part('')
  await until(() => s.doing() === 'go ahead', 'the reply window its question opens')
  assert.equal(s.did()[0], 'session_answered')
  assert.equal(s.spoken.length, 2)
})

test('talked over while it says the first part, told never mind or asked something else: the rest is not said', async t => {
  const over = setup(t, { audioMs: 5000 })
  await over.begin()
  over.flux.turn('StartOfTurn', 'Wait, hang on a second')
  assert.ok(over.stopped(), 'as talking over any answer does')
  const mind = setup(t)
  await mind.begin()
  mind.flux.says('Alex, never mind.')
  assert.ok(mind.stopped())
  const other = setup(t)
  await other.begin()
  other.flux.says('Alex, what time is it?')
  await until(() => other.spoken.at(-1) === 'Ten past three.')
  assert.ok(other.stopped())
  for (const s of [over, mind, other]) {
    const n = s.spoken.length
    await sleep(30)
    assert.equal(s.spoken.length, n)
  }
})

test('someone talks between two parts: the rest waits for them, and goes where Claude reads that they are', async t => {
  const wants: Wanted[] = ['aloud', 'chat', 'nowhere']
  for (const wanted of wants) {
    const s = setup(t, { wanted: () => wanted })
    await s.begin()
    s.flux.turn('StartOfTurn', "Okay, let's go on to")
    assert.ok(!s.stopped(), 'the meeting had heard the first part: this stops nothing')
    s.part('It runs for two weeks.')
    await sleep(60)
    assert.equal(s.spoken.length, 2, 'not over them')
    s.flux.says("Okay, let's go on to the budget for the next quarter.")
    await until(() => s.looks.length === 1)
    assert.deepEqual([s.looks[0].answer, s.looks[0].since], ['It runs for two weeks.', ["Okay, let's go on to the budget for the next quarter."]])
    await until(() => s.doing() !== 'thinking')
    assert.deepEqual(s.spoken.slice(2), wanted === 'aloud' ? ['It runs for two weeks.'] : [])
    assert.deepEqual(s.posts, wanted === 'chat' ? ['Re: When does the pilot start?\nIt runs for two weeks.'] : [])
    assert.equal(s.did()[0], 'session_answered')
    assert.match(s.kept(), /two weeks/)
  }
})

test('only "okay, thanks" between two parts: the rest is said, and Claude is not asked', async t => {
  const s = setup(t, { wanted: () => 'nowhere' })
  await s.begin()
  s.flux.says('Okay, thanks.')
  s.part('It runs for two weeks.')
  await until(() => s.spoken.length === 3)
  assert.deepEqual(s.looks, [])
})

test('in the chat, an answer in parts is one message; asked for the chat between two parts, the rest goes there', async t => {
  const s = setup(t)
  s.flux.says('Alex, answer in the chat.')
  await until(() => s.posts.length === 1)
  s.flux.says('Alex, when does the pilot start?')
  await sleep(20)
  s.part('It starts on the 4th of May.', true)
  await sleep(30)
  assert.equal(s.posts.length, 1, 'it waits for the last part')
  s.part('It runs for two weeks.', false, 'Kick-off at 10.')
  await until(() => s.posts.length === 2)
  assert.equal(s.posts[1], 'It starts on the 4th of May. It runs for two weeks.\n\nKick-off at 10.')

  const u = setup(t)
  await u.begin()
  u.flux.says('Alex, answer in the chat.')
  assert.ok(!u.stopped())
  u.part('It runs for two weeks.', true)
  u.part('It ends on the 18th.')
  await until(() => u.posts.some(p => p.startsWith('Re:')))
  assert.ok(u.posts.includes('Re: When does the pilot start?\nIt runs for two weeks. It ends on the 18th.'))
  assert.equal(u.spoken.length, 2)
})

test('the chat refuses the rest: it is said after all, once', async t => {
  t.mock.method(console, 'error', () => {})
  const s = setup(t, { wanted: () => 'chat', sendChat: () => Promise.reject(new Error('Recall 400')) })
  await s.begin()
  s.flux.says("Okay, let's go on to the budget for the next quarter.")
  s.part('It runs for two weeks.', true)
  s.part('It ends on the 18th.')
  await until(() => s.spoken.length === 3)
  await until(() => s.doing() !== 'thinking')
  assert.deepEqual(s.spoken.slice(2), ['It runs for two weeks. It ends on the 18th.'])
})

test('stopped while it says the first part: the rest is kept, so answered again, in the chat or aloud, Alex has it all', async t => {
  const s = setup(t, { audioMs: 5000 })
  await s.begin()
  s.flux.turn('StartOfTurn', 'Alex, answer in')
  assert.ok(s.stopped())
  s.flux.says('Alex, answer in the chat.')
  await sleep(30)
  assert.equal(s.asked.length, 1, 'it waits for the rest')
  s.part('It runs for two weeks.', false, 'Kick-off at 10.')
  await until(() => s.posts.includes('As I have it now.'))
  for (const words of [/4th of May/, /two weeks/, /Kick-off/]) assert.match(s.asked[1].additions, words)
})

test('answered again in the chat, "Never mind." without the name still stops it', async t => {
  const s = setup(t, { audioMs: 5000 })
  await s.begin()
  ;(s.session as never as { setMode(mode: string, how: string): void }).setMode('chat', 'typed')
  await sleep(20)
  s.flux.turn('StartOfTurn', 'Never')
  s.flux.says('Never mind.')
  s.part('It runs for two weeks.')
  await sleep(60)
  assert.ok(!s.posts.includes('As I have it now.'))
})

test('someone talks while the voice is still made, of a later part or of a whole answer: it waits, and looks where it goes', async t => {
  for (const [whole, words, wanted] of [[false, 'So the fourth, good, then we go on to the budget now.', 'chat'], [true, 'So we go on to the budget for the next quarter now.', 'aloud'], [false, 'Okay, good, thanks.', 'chat']] as const) {
    const s = setup(t, { wanted: () => wanted, delay: line => (/two weeks/.test(line) ? 60 : 0) })
    if (whole) {
      s.flux.says('Alex, when does the pilot start?')
      await until(() => s.spoken.length === 1)
      await sleep(10)
    } else await s.begin()
    s.part('It runs for two weeks.', false, 'Kick-off at 10.')
    await until(() => s.voiced.includes('It runs for two weeks.'))
    s.flux.turn('StartOfTurn', words.split(' ').slice(0, 2).join(' '))
    assert.ok(!s.stopped(), 'the meeting hears nothing yet')
    await sleep(100)
    s.flux.says(words)
    await until(() => s.doing() !== 'thinking')
    const moved = words.length > 20
    assert.equal(s.looks.length, moved ? 1 : 0)
    const lines = s.session.transcript.text().split('\n').filter((l: string) => l.includes('two weeks'))
    assert.equal(lines.length, 1, 'once in the transcript')
    assert.deepEqual(s.posts, moved && wanted === 'chat' ? ['Re: When does the pilot start?\nIt runs for two weeks.\n\nKick-off at 10.'] : ['Kick-off at 10.'])
  }
})

test('asked for the chat while the voice of the next part is made: it goes there', async t => {
  const s = setup(t, { delay: line => (/two weeks/.test(line) ? 60 : 0) })
  await s.begin()
  s.part('It runs for two weeks.', false, 'Kick-off at 10.')
  await until(() => s.voiced.includes('It runs for two weeks.'))
  s.flux.says('Alex, answer in the chat.')
  await until(() => s.posts.some(p => p.startsWith('Re:')))
  assert.ok(s.posts.includes('Re: When does the pilot start?\nIt runs for two weeks.\n\nKick-off at 10.'))
})

test('a part that ends on a question is replied to at once, and its window is not opened later', async t => {
  const s = setup(t)
  await s.begin('It starts on the 4th of May. Shall I give the dates?')
  assert.equal(s.doing(), 'go ahead')
  s.flux.says('Yes please.')
  s.part('It runs for two weeks.')
  await until(() => s.spoken.includes('As I have it now.'))
  assert.equal(s.asked[1].latest, 'Yes please.')
  assert.match(s.asked[1].additions, /two weeks/)

  const u = setup(t)
  await u.begin('It starts on the 4th of May. Shall I give the dates?')
  u.flux.says('No, we have those. Sam, how is the budget going?')
  u.part('')
  await until(() => u.asked.length === 2, 'the reply its window takes, as after any answer')
  await until(() => u.doing() === '')
  u.flux.says('It is going fine, we spent about half of it.')
  await sleep(40)
  assert.equal(u.asked.length, 2, 'said to Sam')

  const v = setup(t)
  await v.begin('Do you want the short version?')
  v.part('It starts on the 4th of May.')
  await until(() => v.spoken.length === 3)
  await sleep(20)
  assert.equal(v.doing(), '', 'Alex has gone on from its question')
})

test('the voice fails on the first part: the details still to come go to the chat, and all of it is kept', async t => {
  t.mock.method(console, 'error', () => {})
  const s = setup(t, { fails: line => /4th/.test(line) })
  s.flux.says('Alex, when does the pilot start?')
  await until(() => s.spoken.length === 1)
  await sleep(10)
  s.part('It starts on the 4th of May.', true)
  await until(() => s.did()[0] === 'failed')
  s.part('It runs for two weeks.', false, 'Kick-off at 10.')
  await until(() => s.posts.length === 1)
  assert.deepEqual(s.posts, ['Kick-off at 10.'])
  assert.match(s.kept(), /two weeks/)
})

test('one word while the voice is still made, from someone Alex waited for: the line is said, and is in the transcript', async t => {
  const s = setup(t, { delay: line => (/two weeks/.test(line) ? 120 : 0) })
  await s.begin()
  s.flux.turn('StartOfTurn')
  await sleep(60)
  s.part('It runs for two weeks.')
  await until(() => s.voiced.includes('It runs for two weeks.'))
  s.flux.says('Budget.')
  await until(() => s.spoken.length === 3)
  await sleep(20)
  assert.match(s.session.transcript.text(), /two weeks/)
})

test('the reply to what Alex asks after another question does not wait for the rest of the answer before it', async t => {
  const s = setup(t, { time: 'Ten past three. Do you want the date too?' })
  await s.begin()
  s.flux.says('Alex, what time is it?')
  await until(() => s.doing() === 'go ahead')
  s.flux.says('Yes please.')
  await until(() => s.asked.length === 3)
})

test('the session ends its answer with an empty reply after the chat was asked for: nothing is posted for it', async t => {
  const s = setup(t)
  await s.begin()
  s.flux.says('Alex, answer in the chat.')
  s.part('')
  await until(() => s.doing() !== 'thinking')
  await sleep(20)
  assert.ok(!s.posts.some(p => p.startsWith('Re:')))
})

test('told to stay quiet after the voice failed: the details that come later are not posted', async t => {
  t.mock.method(console, 'error', () => {})
  const s = setup(t, { fails: line => /4th/.test(line) })
  s.flux.says('Alex, when does the pilot start?')
  await until(() => s.spoken.length === 1)
  await sleep(10)
  s.part('It starts on the 4th of May.', true)
  await until(() => s.did()[0] === 'failed')
  s.flux.says('Alex, stay quiet.')
  s.part('It runs for two weeks.', false, 'Kick-off at 10.')
  await sleep(40)
  assert.ok(!s.posts.includes('Kick-off at 10.'))
})
