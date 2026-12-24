// Who asked: where a meeting has speaker names (SPEAKER_NAMES), Alex tells whoever asked from the others. What someone
// else says isn't read as the rest of the question, nor taken as the reply to what Alex asked back, and Claude is told
// who asked. Whenever it isn't clear who spoke, everything is as it is without names.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { BrainEvent } from '../src/brain/brain.ts'
import type { SessionAnswer } from '../src/bridge.ts'
import { JOIN_LINE } from '../src/consent.ts'
import type { TurnInfo } from '../src/pipeline/deepgram.ts'
import { MeetingSession } from '../src/pipeline/session.ts'
import type { RecallParticipantEvent } from '../src/speakers/events.ts'
import { SpeakerNames } from '../src/speakers/names.ts'

const T0 = 1_800_000_000_000
const wait = (ms = 25) => new Promise<void>(r => setTimeout(r, ms))
async function until(ok: () => boolean) {
  for (let i = 0; i < 300 && !ok(); i++) await wait(10)
}
const PIDS: Record<string, number> = { Priya: 1, Omar: 2, Nova: 3 }

class FakeSocket extends EventEmitter {
  readyState = 1
  states: string[] = []
  send(data: Buffer | string) {
    if (typeof data !== 'string') return
    const msg = JSON.parse(data)
    if (msg.type === 'doing') this.states.push(msg.state)
  }
  close() {}
  terminate() {}
}
class FakeFlux extends EventEmitter {
  send() {}
  close() {}
  audioTime(seconds: number) {
    return T0 + seconds * 1000
  }
}

interface Asked { latest: string; inParts: boolean }
let n = 0
/** A session whose lines are said by someone, or by nobody the meeting could tell (null). Each takes 2 s of the stream. */
async function start(o: { reply?: (latest: string) => BrainEvent; claude?: () => Promise<void>; names?: boolean; ask?: () => Promise<SessionAnswer | null>; stillWanted?: (i: any) => Promise<'nowhere'>; settleMs?: number; joinMs?: number; calledMs?: number } = {}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  const names = new SpeakerNames({ platform: 'google_meet', botName: "Alex (Sam's AI assistant)" })
  const asked: Asked[] = []
  const session = new MeetingSession(ws as never, { meetingKey: `who-${process.pid}-${++n}` }, {
    brain: {
      async *respond(i: { latest: string; inParts?: boolean; signal: AbortSignal }) {
        asked.push({ latest: i.latest, inParts: i.inParts === true })
        await o.claude?.()
        if (!i.signal.aborted) yield o.reply?.(i.latest) ?? { kind: 'say', text: 'It starts in May.' }
      },
      ...(o.stillWanted ? { stillWanted: o.stillWanted } : {}),
    } as never,
    bridge: { ask: o.ask ?? (async () => null), notify: () => {} } as never,
    brief: () => '',
    flux: () => flux as never,
    speak: async function* (text: string) {
      yield Buffer.alloc(text === JOIN_LINE ? (o.joinMs ?? 10) * 32 : 640)
    },
    greetDelayMs: 0, sttFlushMs: 0, leaveDelayMs: 0, nameSettleMs: o.settleMs ?? 60_000,
    ...(o.calledMs ? { calledWindowMs: o.calledMs } : {}),
    ...(o.names === false ? {} : { speakerNames: names }),
  })
  await until(() => session.transcript.lines.length > 0 && (o.joinMs !== undefined || !(session as any).greeting))
  let at = 10
  /** pid: another entry in the participant list than usual. late: Recall hasn't said yet who spoke. */
  const says = (who: string | null, text: string, more: { pid?: number; late?: boolean } = {}): void => {
    const from = at
    at += 3
    if (who && !more.late) {
      const event = (kind: string, rx: number) =>
        names.event({ kind, pid: more.pid ?? PIDS[who], name: who, isHost: null, platform: 'desktop', extra: { key: 'none', stableId: false }, emailPresent: false, at: 0, rel: 0, botId: 'b' } as unknown as RecallParticipantEvent, rx)
      event('speech_on', T0 + from * 1000)
      event('speech_off', T0 + (from + 2) * 1000)
    }
    const turn = { type: 'TurnInfo', turn_index: 0, transcript: text }
    flux.emit('turn', { ...turn, event: 'StartOfTurn' } as TurnInfo)
    flux.emit('turn', { ...turn, event: 'EndOfTurn', words: [{ start: from, end: from + 0.2 }, { start: from + 1.8, end: from + 2 }] } as unknown as TurnInfo)
  }
  return {
    ws, flux, asked, session, says, names,
    latest: () => asked.map(a => a.latest),
    verdicts: () => session.whyNotAnswered(50).lines!,
    done: () => session.transcript.delete(),
  }
}
const ASKS_BACK: BrainEvent = { kind: 'say', text: 'Do you mean the pilot or the launch?' }

test('Claude is told who asked, and gets the line as it was without names or when it is not clear', async () => {
  const m = await start()
  m.says('Priya', 'Alex, when does the pilot start?')
  await until(() => m.asked.length === 1)
  await wait()
  m.says(null, 'Alex, when does it end?')
  await until(() => m.asked.length === 2)
  assert.deepEqual(m.latest(), ['Priya: Alex, when does the pilot start?', 'Alex, when does it end?'])
  m.done()
  const none = await start({ names: false })
  none.says('Priya', 'Alex, when does the pilot start?')
  await until(() => none.asked.length === 1)
  assert.deepEqual(none.latest(), ['Alex, when does the pilot start?'])
  none.done()
})

test("the rest of a question is the asker's own: someone else's words straight after it aren't read into it", async () => {
  for (const [who, latest] of [['Priya', 'Priya: Alex, can you tell us what the timeline is for the pilot?'], [null, 'Priya: Alex, can you tell us\nSpeaker: what the timeline is for the pilot?']] as const) {
    const m = await start({ claude: () => wait(60) })
    m.says('Priya', 'Alex, can you tell us')
    m.says(who, 'what the timeline is for the pilot?')
    await until(() => m.asked.length === 2)
    assert.deepEqual(m.asked.at(-1), { latest, inParts: true })
    m.done()
  }
  const m = await start({ claude: () => wait(60) })
  m.says('Priya', 'Alex, when does the pilot start?')
  m.says('Omar', 'did you send the slides to the client?')
  await until(() => m.verdicts()[0].did === 'answered')
  assert.ok(m.latest().every(l => l === 'Priya: Alex, when does the pilot start?'), JSON.stringify(m.latest()))
  assert.equal(m.verdicts()[0].did, 'answered')
  assert.match(m.verdicts()[1].why, /someone else speaking, so it was not read as part of that question/)
  m.done()
})

test('two people who each ask by name both get an answer, in one reply, with who asked what', async () => {
  const m = await start({ claude: () => wait(60) })
  m.says('Priya', 'Alex, when does the pilot start?')
  m.says('Omar', 'Alex, and who is on it?')
  await until(() => m.asked.length === 2)
  assert.deepEqual(m.asked[1], { latest: 'Priya: Alex, when does the pilot start?\nOmar: Alex, and who is on it?', inParts: true })
  m.done()
})

test("a question to someone else leaves Alex waiting for the reply of whoever it asked", async () => {
  const m = await start({ reply: l => (/launch, please/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK) })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.says('Omar', 'Nova, did you get my mail this morning?')
  await wait()
  assert.equal(m.asked.length, 1)
  assert.equal(m.ws.states.at(-1), 'go ahead', 'still waiting')
  assert.match(m.verdicts().at(-1)!.why, /someone else speaking than whoever it had asked/)
  m.says('Nova', 'I did, and I will answer it after this meeting once I have the numbers.')
  await wait()
  assert.equal(m.asked.length, 1, 'long talk')
  m.says('Priya', 'The launch, please.')
  await until(() => m.asked.length === 2)
  assert.equal(m.latest()[1], 'Priya: The launch, please.')
  m.done()
})

test('a colleague may answer for them, briefly, and anyone may tell Alex never mind or to go', async () => {
  const m = await start({ reply: l => (/The launch/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK) })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.says('Omar', 'The launch.')
  await until(() => m.asked.length === 2)
  assert.equal(m.latest()[1], 'Omar: The launch.')
  m.done()
  const never = await start({ reply: () => ASKS_BACK })
  never.says('Priya', 'Alex, when does it start?')
  await until(() => never.ws.states.at(-1) === 'go ahead')
  never.says('Omar', 'Never mind.')
  assert.equal(never.verdicts().at(-1)!.did, 'stopped')
  assert.notEqual(never.ws.states.at(-1), 'go ahead')
  never.done()
  const go = await start({ reply: () => ASKS_BACK })
  go.says('Priya', 'Alex, when does it start?')
  await until(() => go.ws.states.at(-1) === 'go ahead')
  go.says('Omar', 'Please leave the meeting.')
  await wait()
  assert.equal(go.session.transcript.isDeleted, true)
})

test('when it is not clear who spoke, any line is the reply, as without names', async () => {
  const m = await start({ reply: () => ASKS_BACK })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.says(null, 'did you get my mail this morning?')
  await until(() => m.asked.length === 2)
  assert.equal(m.asked.length, 2)
  m.done()
})

test('after a call, the line without the name is for whoever called', async () => {
  const m = await start()
  m.says('Priya', 'Alex, quick question.')
  await wait()
  m.says('Omar', 'I will be right back.')
  await wait()
  assert.equal(m.asked.length, 0)
  m.says('Priya', 'when does the pilot start?')
  await until(() => m.asked.length === 1)
  assert.deepEqual(m.latest(), ['Priya: when does the pilot start?'])
  m.done()
  const never = await start()
  never.says('Priya', 'Alex, quick question.')
  never.says('Omar', 'Never mind, we have to go.')
  never.says('Priya', 'when does the pilot start?')
  await wait(60)
  assert.equal(never.verdicts()[1].did, 'stopped')
  assert.equal(never.asked.length, 0, 'nothing waits any more')
  never.done()
})

test('Alex may be called for a colleague, who then asks', async () => {
  for (const [call, question] of [
    ['Alex, we have a quick question for you.', 'when does the pilot start?'],
    ['Alex, quick question.', 'when does the pilot start?'],
    ['Alex, about the budget', 'how much is left?'],
  ]) {
    const m = await start()
    m.says('Priya', call)
    m.says('Omar', question)
    await until(() => m.asked.length === 1)
    assert.match(m.latest()[0], new RegExp(`Omar: ${question.replace('?', '\\?')}$`), call)
    m.done()
  }
})

test('someone who dropped and came back is the same person', async () => {
  const m = await start({ reply: () => ASKS_BACK })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.names.event({ kind: 'leave', pid: 1, name: 'Priya', platform: 'desktop' } as unknown as RecallParticipantEvent, T0 + 13_000)
  m.says('Priya', 'Sorry, I dropped off for a moment there. I mean the launch in Berlin.', { pid: 9 })
  await until(() => m.asked.length === 2)
  assert.equal(m.asked.length, 2)
  m.done()
})

test("an entry with Alex's own name is nobody, so not someone else", async () => {
  const { names, says, session } = await start()
  says('Omar', 'I think we are all here now.', { pid: 7 })
  const own = { pid: 8, name: "Alex (Sam's AI assistant)", platform: 'desktop' }
  names.event({ ...own, kind: 'speech_on' } as unknown as RecallParticipantEvent, T0 + 50_000)
  names.event({ ...own, kind: 'speech_off' } as unknown as RecallParticipantEvent, T0 + 53_000)
  assert.equal(names.whoAt({ start: T0 + 10_000, end: T0 + 12_000 }), 7)
  assert.equal(names.whoAt({ start: T0 + 50_000, end: T0 + 53_000 }), null)
  session.transcript.delete()
})

test("the answer to what passed by isn't the reply either, even when it is too short to tell who said it", async () => {
  for (const who of ['Nova', null]) {
    const m = await start({ reply: l => (/The launch/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK) })
    m.says('Priya', 'Alex, when does it start?')
    await until(() => m.ws.states.at(-1) === 'go ahead')
    m.says('Omar', 'Nova, did you get my mail this morning?')
    m.says(who, 'Yes, I did.')
    await wait()
    assert.equal(m.asked.length, 1, `${who}`)
    m.says('Priya', 'The launch.')
    await until(() => m.asked.length === 2)
    assert.equal(m.latest()[1], 'Priya: The launch.')
    m.done()
  }
})

test('a question that passed by is answered once someone says "Alex?" after it', async () => {
  const m = await start({ reply: () => ASKS_BACK })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.says('Omar', 'What is the budget for training?')
  m.says('Omar', 'Alex?')
  await until(() => m.asked.length === 2)
  assert.equal(m.latest()[1], 'Omar: What is the budget for training? Alex?')
  assert.doesNotMatch(m.verdicts().at(-1)!.why, /someone else speaking/)
  m.done()
})

test("a reply the platform first gave to someone else is taken once its name has settled, unless more was said", async () => {
  for (const more of [false, true]) {
    const m = await start({ reply: l => (/launch in Berlin/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK), settleMs: 60 })
    m.says('Priya', 'Alex, when does it start?')
    await until(() => m.ws.states.at(-1) === 'go ahead')
    // Only the end of what Omar said is known at first, and Priya's own speaking comes late.
    const ev = (kind: string, pid: number, name: string, rx: number) => m.names.event({ kind, pid, name, platform: 'desktop' } as unknown as RecallParticipantEvent, T0 + rx * 1000)
    ev('speech_on', 2, 'Omar', 12.5)
    ev('speech_off', 2, 'Omar', 13.75)
    m.says('Priya', 'I mean the launch in Berlin, the one we talked about on Monday.', { late: true })
    assert.match(m.verdicts().at(-1)!.why, /someone else speaking/)
    assert.equal(m.asked.length, 1)
    ev('speech_on', 1, 'Priya', 12.5)
    ev('speech_off', 1, 'Priya', 15.4)
    if (more) m.says('Omar', 'Nova, did you get my mail this morning?')
    await wait(120)
    assert.equal(m.asked.length, more ? 1 : 2)
    if (!more) {
      assert.equal(m.latest()[1], 'Priya: I mean the launch in Berlin, the one we talked about on Monday.')
      assert.equal(m.verdicts().at(-1)!.read, 'reply')
      assert.doesNotMatch(m.verdicts().at(-1)!.why, /someone else speaking/)
    }
    m.done()
  }
})

/** A line of Priya's that seems to be Omar's until Recall says better (settle). from: the second of the stream it starts at. */
function mistaken(m: Awaited<ReturnType<typeof start>>, text: string, from: number) {
  const ev = (kind: string, pid: number, name: string, rx: number) => m.names.event({ kind, pid, name, platform: 'desktop' } as unknown as RecallParticipantEvent, T0 + rx * 1000)
  ev('speech_on', 2, 'Omar', from - 0.5)
  ev('speech_off', 2, 'Omar', from + 0.75)
  m.says('Priya', text, { late: true })
  return () => {
    ev('speech_on', 1, 'Priya', from - 0.5)
    ev('speech_off', 1, 'Priya', from + 2.4)
  }
}

test('such a reply waits while someone is talking, and gives way to what they say', async () => {
  for (const next of ['The launch in Berlin, please.', 'Um.']) {
    const m = await start({ reply: l => (/Berlin/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK), settleMs: 40 })
    m.says('Priya', 'Alex, when does it start?')
    await until(() => m.ws.states.at(-1) === 'go ahead')
    const settle = mistaken(m, 'It is about Berlin and the date we agreed with them on Monday.', 13)
    settle()
    m.flux.emit('turn', { type: 'TurnInfo', turn_index: 1, transcript: '', event: 'StartOfTurn' })
    await wait(150)
    assert.equal(m.asked.length, 1, 'not over them')
    m.says('Priya', next)
    await until(() => m.asked.length === 2)
    assert.equal(m.latest()[1], next === 'Um.' ? 'Priya: It is about Berlin and the date we agreed with them on Monday.' : `Priya: ${next}`)
    await wait(150)
    assert.equal(m.asked.length, 2, 'once')
    m.done()
  }
})

test("such a reply doesn't stop the answer to someone else", async () => {
  let give!: () => void
  const m = await start({ claude: () => new Promise(r => (give = r)), settleMs: 40 })
  m.says('Nova', 'Alex, when does the pilot start?')
  m.says('Priya', 'Alex, quick question.')
  mistaken(m, 'It is about the training and the date we agreed on Monday.', 16)()
  await wait(150)
  assert.equal(m.asked.length, 1)
  give()
  await until(() => m.asked.length === 2)
  give()
  assert.equal(m.verdicts()[0].did, 'answered')
  assert.match(m.latest()[1], /^Priya: It is about the training/)
  await until(() => m.verdicts()[2].did === 'answered')
  m.done()
})

test('a question after a second call is answered with the one still open, not instead of it', async () => {
  const m = await start({ claude: () => wait(60) })
  m.says('Priya', 'Alex, when does the pilot start?')
  m.says('Omar', 'Alex, quick question.')
  m.says('Omar', 'when does the training end?')
  await until(() => m.asked.length === 2)
  assert.deepEqual(m.asked[1], { latest: 'Priya: Alex, when does the pilot start?\nOmar: when does the training end?', inParts: true })
  m.done()
})

test('a reply too short to tell who said it is taken once the answer to what passed by has come, or the moment is over', async () => {
  const m = await start({ reply: l => (/The launch/.test(l) ? { kind: 'say', text: 'In June.' } : ASKS_BACK) })
  m.says('Priya', 'Alex, when does it start?')
  await until(() => m.ws.states.at(-1) === 'go ahead')
  m.says('Omar', 'Nova, did you get my mail this morning?')
  m.says(null, 'Yes.')
  await wait()
  assert.equal(m.asked.length, 1)
  m.says(null, 'The launch.')
  await until(() => m.asked.length === 2)
  assert.equal(m.latest()[1], 'The launch.')
  m.done()
})

test('a question that goes on during the consent line ends a call made meanwhile', async () => {
  const m = await start({ joinMs: 250 })
  m.says('Priya', 'Alex, when does it start?')
  m.says('Omar', 'Alex, quick question.')
  m.says('Priya', 'for the pilot in Berlin?')
  m.says('Nova', 'I will be right back.')
  await until(() => !(m.session as any).greeting && m.asked.length === 1)
  m.says('Nova', 'I will be right back, sorry.')
  await wait(60)
  assert.deepEqual(m.latest(), ['Priya: Alex, when does it start? for the pilot in Berlin?'])
  m.done()
})

test("other people's talk during the consent line leaves the caller's window to come", async () => {
  const m = await start({ joinMs: 200, calledMs: 60 })
  m.says('Priya', 'Alex, quick question.')
  await wait(90)
  m.says('Omar', 'I will be right back.')
  await until(() => !(m.session as any).greeting)
  m.says('Priya', 'when does the pilot start?')
  await until(() => m.asked.length === 1)
  assert.deepEqual(m.latest(), ['Priya: when does the pilot start?'])
  m.done()
})

test('a slide command from someone else ends the window, as any command does', async () => {
  const m = await start()
  m.says('Priya', 'Alex, quick question.')
  const nothing = () => {}
  ;(m.session as any).presenter = { hear: (t: string) => (/slide five/i.test(t) ? 'go to slide 5' : null), hold: nothing, addressed: nothing, hearing: nothing, onScreenLine: () => '', forBrain: () => undefined, collapse: () => undefined, current: 'narrating' }
  m.says('Omar', 'Slide five.')
  assert.equal(m.verdicts().at(-1)!.did, 'slide_command')
  assert.doesNotMatch(m.verdicts().at(-1)!.why, /someone else speaking/)
  assert.notEqual(m.ws.states.at(-1), 'go ahead')
  ;(m.session as any).presenter = null
  m.done()
})

test("whether an answer is still wanted is judged knowing who asked and who said what since", async () => {
  let given: any
  let answer!: (a: SessionAnswer) => void
  const m = await start({
    reply: () => ({ kind: 'ask_session', question: 'When does the pilot start?' }),
    ask: () => new Promise(r => (answer = r)),
    stillWanted: async i => ((given = i), 'nowhere'),
  })
  m.says('Priya', 'Alex, when does the pilot start?')
  await until(() => m.verdicts()[0].did === 'handed')
  await wait(60)
  m.says('Omar', 'I have it here, it starts on Monday.')
  m.says(null, 'Good, then we can plan the training.')
  answer({ spoken: 'It starts on Monday.' })
  await until(() => given)
  assert.equal(given.askedBy, 'Priya')
  assert.deepEqual(given.since, ['Omar: I have it here, it starts on Monday.', 'Good, then we can plan the training.'])
  m.done()
})
