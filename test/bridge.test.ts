import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { LATE_QUESTIONS_KEPT, LEFT_NOTE, MAX_PARTS, SERVICE_FEATURES, SessionBridge, type SessionAnswer, wholeAnswer } from '../src/bridge.ts'

test('a question reaches the session and its reply comes back', async () => {
  const wss = new WebSocketServer({ port: 0 })
  const bridge = new SessionBridge({ transcript: () => 'Speaker: hi', postChat: async () => ({ ok: true }), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) })
  wss.on('connection', ws => bridge.attach(ws))
  const port = (wss.address() as { port: number }).port

  const client = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise(r => client.on('open', r))
  client.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.type === 'question') client.send(JSON.stringify({ type: 'reply', id: msg.id, spoken: `Answer to: ${msg.question}`, detail: 'more' }))
    if (msg.type === 'transcript') client.emit('transcript', msg.text)
  })
  await new Promise(r => setTimeout(r, 50))

  const answer = await bridge.ask({ question: 'status?', asked_by: 'p', meeting: 'm', context: '' }, 2000)
  assert.deepEqual(answer, { spoken: 'Answer to: status?', detail: 'more' })

  const transcript = new Promise(r => client.once('transcript', r))
  client.send(JSON.stringify({ type: 'get_transcript', request_id: 'r1' }))
  assert.equal(await transcript, 'Speaker: hi')

  client.close()
  wss.close()
})

// --- Several linked sessions ----------------------------------------------------
const quiet = () => ({ transcript: () => 'Speaker: hi', postChat: async () => ({ ok: true }), setBrief: () => {}, joinMeeting: async () => ({ note: 'joining', meeting: 'k1' }) })
const settle = (ms = 50) => new Promise(r => setTimeout(r, ms))
const question = { question: 'status?', asked_by: 'p', meeting: 'm', context: '' }

function serve(bridge: SessionBridge) {
  const wss = new WebSocketServer({ port: 0 })
  wss.on('connection', ws => bridge.attach(ws))
  return { wss, port: (wss.address() as { port: number }).port }
}

/** A fake channel server: links, says hello, and keeps what it receives. */
async function link(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const got: any[] = []
  // What the service says it can do, on every link, is not part of what these tests follow.
  ws.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.type !== 'service') got.push(msg)
  })
  await new Promise(r => ws.on('open', r))
  ws.send(JSON.stringify({ type: 'hello' }))
  await settle()
  const send = (msg: object) => ws.send(JSON.stringify(msg))
  const questions = () => got.filter(m => m.type === 'question')
  return { ws, got, send, questions }
}

test('several sessions stay linked, and the one that claims gets the questions', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  assert.equal(a.ws.readyState, WebSocket.OPEN)
  assert.equal(b.ws.readyState, WebSocket.OPEN)
  assert.equal(bridge.connected, true)

  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(question, 2000)
  bridge.notify({ type: 'meeting_started', meeting: 'm' })
  await settle()
  assert.equal(a.questions().length, 1)
  assert.equal(b.got.length, 0, 'the idle session hears nothing')
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'From a.' })
  assert.deepEqual(await answer, { spoken: 'From a.', detail: undefined })

  a.ws.close()
  b.ws.close()
  wss.close()
})

test('the end of a meeting says when several sessions were told of it, as none has claimed its questions', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  const over = { type: 'meeting_ended' as const, meeting: 'm', transcript_file: '/t.md', questions: [], minutes_file: '/m.md' }
  bridge.notify(over)
  await settle()
  assert.deepEqual([a.got, b.got], [[{ ...over, several: true }], [{ ...over, several: true }]])
  a.send({ type: 'claim' })
  await settle()
  bridge.notify(over)
  await settle()
  assert.deepEqual([a.got.at(-1), a.got.length, b.got.length], [over, 2, 1])
  a.ws.close()
  b.ws.close()
  wss.close()
})

test('reading the transcript, saving the brief or posting in the chat does not take the questions', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  a.send({ type: 'claim', at: Date.now() - 60_000 }) // a used a tool a minute ago
  await settle()
  b.send({ type: 'get_transcript', request_id: 't1' })
  b.send({ type: 'set_brief', request_id: 's1', markdown: '# brief' })
  b.send({ type: 'post_chat', request_id: 'p1', message: 'hi' })
  await settle()
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([a.questions().length, b.questions().length], [1, 0])

  // join_meeting and reply do: the session that sends Alex into a meeting gets its questions.
  b.send({ type: 'join_meeting', request_id: 'j1', meeting_url: 'https://zoom.us/j/1' })
  await settle()
  assert.deepEqual(b.got.find(m => m.type === 'ack' && m.request_id === 'j1'), { type: 'ack', request_id: 'j1', ok: true, note: 'joining', meeting: 'k1' })
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([a.questions().length, b.questions().length], [1, 1])

  a.send({ type: 'reply', id: 'nothing-pending', spoken: 'x' })
  await settle()
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([a.questions().length, b.questions().length], [2, 1])

  a.ws.close()
  b.ws.close()
  wss.close()
})

test('after a restart, the session that used the service last gets the questions, whichever order they relink in', async () => {
  for (const order of [['x', 'y'], ['y', 'x']] as const) {
    const bridge = new SessionBridge(quiet())
    const { wss, port } = serve(bridge)
    const now = Date.now()
    // y used next_question a minute ago; x only set the brief long before (an old claim).
    const at = { x: now - 600_000, y: now - 60_000 }
    const s: Record<string, Awaited<ReturnType<typeof link>>> = {}
    for (const name of order) {
      s[name] = await link(port)
      s[name].send({ type: 'claim', at: at[name] })
      await settle(20)
    }
    void bridge.ask(question, 200)
    await settle()
    assert.deepEqual([s.x.questions().length, s.y.questions().length], [0, 1], `relinked in the order ${order.join(', ')}`)
    s.x.ws.close()
    s.y.ws.close()
    wss.close()
  }
})

test('a claim cannot be dated in the future', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  a.send({ type: 'claim', at: Date.now() + 3_600_000 })
  await settle(20)
  b.send({ type: 'claim' }) // now, which is later than a's claim once capped at its arrival
  await settle()
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([a.questions().length, b.questions().length], [0, 1])
  a.ws.close()
  b.ws.close()
  wss.close()
})

test("a session whose meeting-assistant is waiting keeps the questions until its hold ends", async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const y = await link(port)
  const x = await link(port)
  y.send({ type: 'claim', at: Date.now() - 1000, hold_until: Date.now() + 300 })
  await settle(20)
  x.send({ type: 'claim' }) // a later claim from another session, without an assistant
  await settle()
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([y.questions().length, x.questions().length], [1, 0], 'the waiting assistant keeps them')

  await settle(300) // y's hold has ended
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([y.questions().length, x.questions().length], [1, 1], 'then the latest claim wins')
  y.ws.close()
  x.ws.close()
  wss.close()
})

test('an answer to a request goes back to the session that made it', async () => {
  const bridge = new SessionBridge({ ...quiet(), postChat: async () => (await settle(100), { ok: true }) })
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  b.send({ type: 'post_chat', request_id: 'p1', message: 'hello' })
  await settle(20)
  a.send({ type: 'claim' }) // a becomes active before b's chat is acknowledged
  await settle(200)
  assert.deepEqual(b.got, [{ type: 'ack', request_id: 'p1', ok: true }])
  assert.deepEqual(a.got, [])
  a.ws.close()
  b.ws.close()
  wss.close()
})

test('a reply from another session than the one asked still answers the question', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(question, 2000)
  await settle()
  assert.equal(b.questions().length, 0)
  b.send({ type: 'reply', id: a.questions()[0].id, spoken: 'From b.' })
  assert.deepEqual(await answer, { spoken: 'From b.', detail: undefined })
  a.ws.close()
  b.ws.close()
  wss.close()
})

test("a session closing ends only the questions sent to it", async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  a.send({ type: 'claim' })
  await settle()

  const first = bridge.ask(question, 2000)
  await settle()
  b.ws.close()
  await settle()
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'Still answered.' })
  assert.deepEqual(await first, { spoken: 'Still answered.', detail: undefined })

  const second = bridge.ask(question, 2000)
  await settle()
  a.ws.close()
  assert.equal(await second, null)
  assert.equal(bridge.connected, false)
  wss.close()
})

test('with no claim, every linked session gets the question and the first reply wins', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  const c = await link(port) // an idle spare, linked last
  const answer = bridge.ask(question, 2000)
  bridge.notify({ type: 'meeting_started', meeting: 'm' })
  await settle()
  assert.deepEqual([a, b, c].map(s => s.questions().length), [1, 1, 1])
  assert.deepEqual([a, b, c].map(s => s.got.filter(m => m.type === 'meeting_started').length), [1, 1, 1])
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'From a.' })
  assert.deepEqual(await answer, { spoken: 'From a.', detail: undefined })

  // Answering claimed the questions for a.
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([a, b, c].map(s => s.questions().length), [2, 1, 1])
  for (const s of [a, b, c]) s.ws.close()
  wss.close()
})

test('a question sent to every session ends only once all of them have closed', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  let settled = false
  const answer = bridge.ask(question, 2000).then(r => ((settled = true), r))
  await settle()
  b.ws.close()
  await settle()
  assert.equal(settled, false, 'a can still answer')
  a.ws.close()
  assert.equal(await answer, null)
  wss.close()
})

test('once the claiming session closes, the questions go to every other session', async () => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  const a = await link(port)
  const b = await link(port)
  const c = await link(port)
  a.send({ type: 'claim' })
  await settle()
  a.ws.close()
  await settle()
  void bridge.ask(question, 200)
  await settle()
  assert.deepEqual([b, c].map(s => s.questions().length), [1, 1])
  b.ws.close()
  c.ws.close()
  wss.close()
})

test('asking with no session linked returns null at once', async () => {
  const bridge = new SessionBridge({ transcript: () => '', postChat: async () => ({ ok: false }), setBrief: () => {}, joinMeeting: async () => ({ note: '' }) })
  assert.equal(await bridge.ask({ question: 'q', asked_by: 'p', meeting: 'm', context: '' }), null)
})

test('join_meeting from the session is acknowledged with the result or the reason it failed', async () => {
  const wss = new WebSocketServer({ port: 0 })
  const joined: string[] = []
  const bridge = new SessionBridge({
    transcript: () => '',
    postChat: async () => ({ ok: false }),
    setBrief: () => {},
    joinMeeting: async url => {
      if (!url.includes('zoom.us')) throw new Error('Pass a Zoom meeting link')
      joined.push(url)
      return { note: 'Alex is joining', meeting: 'k1' }
    },
  })
  wss.on('connection', ws => bridge.attach(ws))
  const port = (wss.address() as { port: number }).port
  const client = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise(r => client.on('open', r))
  const acks = new Map<string, any>()
  client.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.type === 'ack') acks.set(msg.request_id, msg)
  })

  client.send(JSON.stringify({ type: 'join_meeting', request_id: 'j1', meeting_url: 'https://us06web.zoom.us/j/123' }))
  client.send(JSON.stringify({ type: 'join_meeting', request_id: 'j2', meeting_url: 'https://example.com' }))
  for (let i = 0; i < 40 && acks.size < 2; i++) await new Promise(r => setTimeout(r, 25))

  assert.deepEqual(acks.get('j1'), { type: 'ack', request_id: 'j1', ok: true, note: 'Alex is joining', meeting: 'k1' })
  assert.equal(acks.get('j2').ok, false)
  assert.match(acks.get('j2').note, /Zoom meeting link/)
  assert.deepEqual(joined, ['https://us06web.zoom.us/j/123'])
  client.close()
  wss.close()
})

// --- Replies after Alex has stopped waiting ----------------------------------------------------------
const acked = async (s: Awaited<ReturnType<typeof link>>, requestId: string) => {
  for (let i = 0; i < 40 && !s.got.some(m => m.type === 'ack' && m.request_id === requestId); i++) await settle(10)
  return s.got.find(m => m.type === 'ack' && m.request_id === requestId)
}

/** A bridge whose late-answer handler keeps what it is given, or refuses with `refuse`. */
function keeping(refuse?: string, options?: { lateAnswerMs?: number; partWaitMs?: number }) {
  const kept: { meeting: string; question: string; answer: SessionAnswer }[] = []
  const bridge = new SessionBridge(
    {
      ...quiet(),
      lateAnswer: (meeting, question, answer) => {
        if (refuse) return { ok: false, note: refuse }
        kept.push({ meeting, question, answer })
        return { ok: true }
      },
    },
    options,
  )
  return { bridge, kept, ...serve(bridge) }
}

const pilot = { question: 'When does the pilot start?', asked_by: 'meeting participant', meeting: 'k1', context: '' }

test('a reply is acknowledged as said while Alex is still waiting for it', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(pilot, 2000)
  await settle()
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.deepEqual(await answer, { spoken: 'On 3 March.', detail: undefined })
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: true })
  assert.deepEqual(kept, [], 'said, so the session keeps it itself')
  a.ws.close()
  wss.close()
})

test("a reply after Alex stopped waiting is not said, but is kept with that meeting's additions", async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  assert.equal(await bridge.ask(pilot, 50), null, "Alex has told the meeting he couldn't reach Sam's notes")
  const id = a.questions()[0].id
  a.send({ type: 'reply', id, spoken: 'On 3 March.', detail: 'Kick-off at 10.', request_id: 'r1' })
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: false, late: true, why: 'timeout', kept: true })
  assert.deepEqual(kept, [{ meeting: 'k1', question: 'When does the pilot start?', answer: { spoken: 'On 3 March.', detail: 'Kick-off at 10.' } }])

  // Kept once: a second reply to it finds nothing waiting.
  a.send({ type: 'reply', id, spoken: 'On 3 March, again.', request_id: 'r2' })
  const again = await acked(a, 'r2')
  assert.equal(again.ok, false)
  assert.equal(again.late, undefined)
  assert.match(again.note, /not waiting for that answer/)
  assert.equal(kept.length, 1)
  a.ws.close()
  wss.close()
})

test('a late answer the meeting refuses, after a leave or once it is over, is acknowledged as not kept, with why', async () => {
  const { bridge, kept, wss, port } = keeping('Alex has been asked to leave this meeting')
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  await bridge.ask(pilot, 50)
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.deepEqual(await acked(a, 'r1'), {
    type: 'ack',
    request_id: 'r1',
    ok: false,
    late: true,
    why: 'timeout',
    kept: false,
    note: 'Alex has been asked to leave this meeting',
  })
  assert.deepEqual(kept, [])
  a.ws.close()
  wss.close()
})

test('a reply to a question nobody asked, or that another session answered first, is neither said nor kept', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  const b = await link(port)

  // No claim: both get the question, and the first reply wins.
  const answer = bridge.ask(pilot, 2000)
  await settle()
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'From a.', request_id: 'ra' })
  assert.deepEqual(await answer, { spoken: 'From a.', detail: undefined })
  b.send({ type: 'reply', id: b.questions()[0].id, spoken: 'From b.', request_id: 'rb' })
  assert.equal((await acked(a, 'ra')).ok, true)
  const second = await acked(b, 'rb')
  assert.equal(second.ok, false)
  assert.equal(second.late, undefined)

  a.send({ type: 'reply', id: 'never-asked', spoken: 'Hello.', request_id: 'r0' })
  const never = await acked(a, 'r0')
  assert.equal(never.ok, false)
  assert.equal(never.late, undefined)
  assert.deepEqual(kept, [])
  a.ws.close()
  b.ws.close()
  wss.close()
})

test('a reply without a request_id, from an older channel server, is not acknowledged', async () => {
  const { bridge, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(pilot, 2000)
  await settle()
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.' })
  assert.deepEqual(await answer, { spoken: 'On 3 March.', detail: undefined })
  await settle()
  assert.equal(a.got.some(m => m.type === 'ack'), false)
  a.ws.close()
  wss.close()
})

test('a question is remembered for late answers for a while only, and only so many of them', async () => {
  const { bridge, kept, wss, port } = keeping(undefined, { lateAnswerMs: 150 })
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  await bridge.ask(pilot, 10)
  await settle(200) // longer than it is remembered
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.equal((await acked(a, 'r1')).late, undefined, 'forgotten')

  await Promise.all(Array.from({ length: LATE_QUESTIONS_KEPT + 1 }, () => bridge.ask(pilot, 1)))
  await settle()
  const asked = a.questions().slice(1)
  assert.equal(asked.length, LATE_QUESTIONS_KEPT + 1)
  a.send({ type: 'reply', id: asked[0].id, spoken: 'The oldest.', request_id: 'r2' })
  a.send({ type: 'reply', id: asked.at(-1).id, spoken: 'The newest.', request_id: 'r3' })
  assert.equal((await acked(a, 'r2')).late, undefined, 'the oldest made way')
  assert.equal((await acked(a, 'r3')).kept, true)
  assert.deepEqual(kept.map(k => k.answer.spoken), ['The newest.'])
  a.ws.close()
  wss.close()
})

test('a question whose only session closed is remembered too, so a reply after it relinks is kept', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(pilot, 2000)
  await settle()
  const id = a.questions()[0].id
  a.ws.close()
  assert.equal(await answer, null)
  const relinked = await link(port)
  relinked.send({ type: 'reply', id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.equal((await acked(relinked, 'r1')).kept, true)
  assert.deepEqual(kept.map(k => k.meeting), ['k1'])
  relinked.ws.close()
  wss.close()
})

/** The words of the questions the bridge still holds in memory. Private on purpose: the tests look, to see what is kept. */
const held = (bridge: SessionBridge) => [...(bridge as any).expired.values()].map((e: { question: string }) => e.question)

test("once a meeting's end says its transcript was deleted (a leave or removal), its questions are forgotten at once", async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  await bridge.ask(pilot, 10)
  await bridge.ask({ ...pilot, meeting: 'k2' }, 10)
  const [k1, k2] = a.questions().map(q => q.id)
  bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '', questions: [], minutes_file: '', no_minutes: 'Alex was asked to leave.' })
  // A page that dropped ends one session of a meeting that may go on in another: k2's question stays.
  bridge.notify({ type: 'meeting_ended', meeting: 'k2', transcript_file: '/data/k2.md', questions: [], minutes_file: '' })
  assert.deepEqual(held(bridge), ['', 'When does the pilot start?'], "no word of k1's question is left in memory")
  a.send({ type: 'reply', id: k1, spoken: 'On 3 March.', request_id: 'r1' })
  a.send({ type: 'reply', id: k2, spoken: 'On 4 March.', request_id: 'r2' })
  // Only that it was asked is remembered, so the reply hears why nothing is kept, rather than to try add_to_brief.
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: false, late: true, why: 'timeout', kept: false, note: LEFT_NOTE })
  assert.equal((await acked(a, 'r2')).late, true, 'the handler decides whether that meeting is still on')
  assert.deepEqual(kept.map(k => k.meeting), ['k2'])
  a.ws.close()
  wss.close()
})

test('a question still waiting when Alex is asked to leave is given up and forgotten with the meeting', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(pilot, 2000) // no signal: as from a caller that cannot say its turn has stopped
  await settle()
  bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '', questions: [], minutes_file: '', no_minutes: 'Alex was asked to leave.' })
  assert.equal(await answer, null, 'given up at once, not after the 2 s wait')
  assert.deepEqual(held(bridge), [''], 'and its words are not put back into memory')
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: false, late: true, why: 'stopped', kept: false, note: LEFT_NOTE })
  assert.deepEqual(kept, [])
  a.ws.close()
  wss.close()
})

test('questions given up on are forgotten after the late-answer time, even when nothing else happens on the bridge', async () => {
  const { bridge, wss, port } = keeping(undefined, { lateAnswerMs: 60 })
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  await bridge.ask(pilot, 5)
  bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '/data/k1.md', questions: [], minutes_file: '/data/minutes/k1.md' })
  assert.deepEqual(held(bridge), ['When does the pilot start?'])
  await settle(150)
  assert.deepEqual(held(bridge), [], 'no other question timed out and no late reply came, and it is gone all the same')
  a.ws.close()
  wss.close()
})

// --- The turn that asked stops (talked over, never mind, a new question, a leave, the page gone) -------------

test('when the turn that asked stops, Alex stops waiting at once, and a reply is acknowledged as late because the meeting moved on, and kept', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const turn = new AbortController()
  const started = Date.now()
  const answer = bridge.ask(pilot, 2000, turn.signal)
  await settle()
  turn.abort()
  assert.equal(await answer, null)
  assert.ok(Date.now() - started < 1000, 'not after the 2 s wait')
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: false, late: true, why: 'stopped', kept: true })
  assert.deepEqual(kept.map(k => k.answer.spoken), ['On 3 March.'], 'kept through the late path, once')
  a.ws.close()
  wss.close()
})

test('a turn that has already stopped asks nothing, and one that stops after its answer came changes nothing', async () => {
  const { bridge, kept, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const stopped = new AbortController()
  stopped.abort()
  assert.equal(await bridge.ask(pilot, 2000, stopped.signal), null)
  await settle()
  assert.equal(a.questions().length, 0, 'nothing went to the session')

  const turn = new AbortController()
  const answer = bridge.ask(pilot, 2000, turn.signal)
  await settle()
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.deepEqual(await answer, { spoken: 'On 3 March.', detail: undefined })
  turn.abort()
  assert.deepEqual(await acked(a, 'r1'), { type: 'ack', request_id: 'r1', ok: true })
  assert.deepEqual(held(bridge), [], 'answered in time: nothing to remember')
  assert.deepEqual(kept, [])
  a.ws.close()
  wss.close()
})

test('a question that timed out stays a timeout when its turn stops afterwards', async () => {
  const { bridge, wss, port } = keeping()
  const a = await link(port)
  a.send({ type: 'claim' })
  await settle()
  const turn = new AbortController()
  assert.equal(await bridge.ask(pilot, 20, turn.signal), null)
  turn.abort() // Alex was talked over while saying he couldn't reach Sam's notes
  a.send({ type: 'reply', id: a.questions()[0].id, spoken: 'On 3 March.', request_id: 'r1' })
  assert.equal((await acked(a, 'r1')).why, 'timeout', "the meeting heard that Alex couldn't reach the notes")
  a.ws.close()
  wss.close()
})

// --- post_chat ---------------------------------------------------------------------------------------------

test("post_chat carries the meeting's key to the voice service, and its answer back to the session", async () => {
  const posted: { message: string; meeting?: string }[] = []
  const bridge = new SessionBridge({
    ...quiet(),
    postChat: async (message, meeting) => {
      posted.push({ message, meeting })
      return meeting === 'k9' ? { ok: false, note: 'Alex is not in that meeting right now' } : { ok: true }
    },
  })
  const { wss, port } = serve(bridge)
  const a = await link(port)
  a.send({ type: 'post_chat', request_id: 'p1', message: 'The deck is in the shared folder.', meeting: 'k1' })
  a.send({ type: 'post_chat', request_id: 'p2', message: 'Hello.', meeting: 'k9' })
  a.send({ type: 'post_chat', request_id: 'p3', message: 'Hi.' })
  a.send({ type: 'post_chat', request_id: 'p4', message: 'Hi.', meeting: 42 })
  for (const id of ['p1', 'p2', 'p3', 'p4']) await acked(a, id)
  assert.deepEqual(posted, [
    { message: 'The deck is in the shared folder.', meeting: 'k1' },
    { message: 'Hello.', meeting: 'k9' },
    { message: 'Hi.', meeting: undefined },
    { message: 'Hi.', meeting: undefined },
  ])
  assert.deepEqual(await acked(a, 'p1'), { type: 'ack', request_id: 'p1', ok: true })
  assert.deepEqual(await acked(a, 'p2'), { type: 'ack', request_id: 'p2', ok: false, note: 'Alex is not in that meeting right now' })
  a.ws.close()
  wss.close()
})

// --- What the service can do, and a meeting's brief ----------------------------------------------------------

/** A bridge served for one test, closed after it whether it passes or fails (an open server would keep the file running). */
function served(t: { after: (fn: () => unknown) => void }, handlers: Partial<ConstructorParameters<typeof SessionBridge>[0]> = {}) {
  const bridge = new SessionBridge({ ...quiet(), ...handlers })
  const { wss, port } = serve(bridge)
  t.after(() => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
  })
  const linked = async () => {
    const l = await link(port)
    t.after(() => l.ws.terminate())
    return l
  }
  return { bridge, port, linked }
}

test('every link hears first what the voice service can do', async t => {
  const { port } = served(t)
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  t.after(() => ws.terminate())
  const first = new Promise(resolve => {
    ws.once('message', raw => resolve(JSON.parse(raw.toString())))
    setTimeout(() => resolve('nothing within 2 s'), 2000).unref()
  })
  assert.deepEqual(await first, { type: 'service', features: [...SERVICE_FEATURES] })
  assert.deepEqual([...SERVICE_FEATURES], ['meeting_brief', 'why_not_answered', 'share_test', 'slides', 'reply_parts', 'share_view'])
})

test('a set_brief the voice service cannot save is acknowledged with why, and nothing is left to crash it', async t => {
  const rejections: unknown[] = []
  const onRejection = (r: unknown) => void rejections.push(r)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  const { linked } = served(t, {
    setBrief: markdown => {
      if (markdown === 'fails') throw new Error("EISDIR: illegal operation on a directory, open 'data/brief.md'")
    },
  })
  const a = await linked()
  a.send({ type: 'set_brief', request_id: 's1', markdown: 'fails' })
  a.send({ type: 'set_brief', request_id: 's2', markdown: '# Brief' })
  assert.deepEqual(await acked(a, 's1'), { type: 'ack', request_id: 's1', ok: false, note: "EISDIR: illegal operation on a directory, open 'data/brief.md'" })
  assert.deepEqual(await acked(a, 's2'), { type: 'ack', request_id: 's2', ok: true })
  await settle()
  assert.deepEqual(rejections, [])
})

test("join_meeting passes the meeting's brief on as it came, so the service can refuse one that is not text", async t => {
  const briefs: unknown[] = []
  const { linked } = served(t, { joinMeeting: async (_url, brief) => (briefs.push(brief), { note: 'joining', meeting: 'k1' }) })
  const a = await linked()
  a.send({ type: 'join_meeting', request_id: 'j1', meeting_url: 'https://zoom.us/j/1', brief: '# Acme' })
  a.send({ type: 'join_meeting', request_id: 'j2', meeting_url: 'https://zoom.us/j/1' })
  a.send({ type: 'join_meeting', request_id: 'j3', meeting_url: 'https://zoom.us/j/1', brief: 42 })
  a.send({ type: 'join_meeting', request_id: 'j4', meeting_url: 'https://zoom.us/j/1', brief: null })
  for (const id of ['j1', 'j2', 'j3', 'j4']) await acked(a, id)
  assert.deepEqual(briefs, ['# Acme', undefined, 42, undefined])
})

test("get_brief gives the service's answer for a key that can be a meeting's, and unknown_meeting for anything else", async t => {
  const asked: string[] = []
  const { linked } = served(t, {
    meetingBrief: meeting => {
      asked.push(meeting)
      if (meeting === 'k-throws') throw new Error('broken')
      return meeting === 'k-own' ? { brief_for: 'this_meeting', text: '# Acme' } : { brief_for: 'shared' }
    },
  })
  const a = await linked()
  const brief = async (id: string, meeting: unknown) => {
    a.send({ type: 'get_brief', request_id: id, meeting })
    for (let i = 0; i < 40 && !a.got.some(m => m.request_id === id); i++) await settle(10)
    const { type, request_id: _, ...rest } = a.got.find(m => m.request_id === id)
    assert.equal(type, 'brief')
    return rest
  }
  assert.deepEqual(await brief('b1', 'k-own'), { brief_for: 'this_meeting', text: '# Acme' })
  assert.deepEqual(await brief('b2', 'k-other'), { brief_for: 'shared' })
  assert.deepEqual(await brief('b3', 'k-throws'), { brief_for: 'unknown_meeting' })
  for (const [i, key] of ['../brief.md', '', 'x'.repeat(101), 42, undefined].entries()) {
    assert.deepEqual(await brief(`b${i + 4}`, key), { brief_for: 'unknown_meeting' }, String(key))
  }
  assert.deepEqual(asked, ['k-own', 'k-other', 'k-throws'], 'only keys that can be a meeting\'s reach the service')
  assert.equal(a.got.some(m => m.type === 'question'), false)

  // A voice service without the handler knows no meeting's brief.
  const b = await served(t).linked()
  b.send({ type: 'get_brief', request_id: 'x1', meeting: 'k-own' })
  for (let i = 0; i < 40 && !b.got.some(m => m.request_id === 'x1'); i++) await settle(10)
  assert.deepEqual(b.got.find(m => m.request_id === 'x1'), { type: 'brief', request_id: 'x1', brief_for: 'unknown_meeting' })
})

// --- A session that can't take a question ---------------------------------------------------------------------
/** A linked session that says whether it can be sent questions, as a channel does when it links. */
async function linkSaying(port: number, canPush: boolean, unconfirmed?: boolean) {
  const s = await link(port)
  s.send({ type: 'hello', can_push: canPush, ...(unconfirmed ? { unconfirmed } : {}) })
  await settle(20)
  return s
}

/** Asks, noting why Alex stopped waiting (if it did) and how long it took. */
function asking(bridge: SessionBridge, timeoutMs = 2000) {
  const started = Date.now()
  const out: { why?: string; ms?: number } = {}
  const answer = bridge.ask(question, timeoutMs, undefined, why => {
    out.why = why
    out.ms = Date.now() - started
  })
  return { answer, out }
}

test('a question the active session cannot take goes on to the most recently used session that can be sent one', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const older = await linkSaying(port, true) // used long ago
  const recent = await linkSaying(port, true) // used a minute ago
  const codex = await linkSaying(port, false) // can't be sent one: another Codex session
  const owner = await linkSaying(port, false) // the active one, with no meeting-assistant running
  t.after(() => [older, recent, codex, owner].forEach(s => s.ws.terminate()))
  older.send({ type: 'claim', at: Date.now() - 600_000 })
  recent.send({ type: 'claim', at: Date.now() - 60_000 })
  codex.send({ type: 'claim', at: Date.now() - 30_000 })
  owner.send({ type: 'claim' })
  await settle()

  const { answer, out } = asking(bridge)
  await settle()
  assert.deepEqual([older, recent, codex, owner].map(s => s.questions().length), [0, 0, 0, 1], 'the active session first')
  const asked = owner.questions()[0]
  owner.send({ type: 'no_taker', id: asked.id })
  await settle()
  assert.deepEqual([older, recent, codex].map(s => s.questions().length), [0, 1, 0], 'then the most recently used that can be sent one')
  assert.deepEqual(recent.questions()[0], asked, 'the same question, all of it')
  recent.send({ type: 'reply', id: asked.id, spoken: 'From recent.' })
  assert.deepEqual(await answer, { spoken: 'From recent.', detail: undefined })
  assert.equal(out.why, undefined)
})

test('when no session can take a question, Alex stops waiting at once, and a late reply hears why', async t => {
  const { bridge, wss, port } = keeping()
  t.after(() => wss.close())
  const owner = await linkSaying(port, false)
  const other = await linkSaying(port, false)
  t.after(() => [owner, other].forEach(s => s.ws.terminate()))
  owner.send({ type: 'claim' })
  await settle()

  const { answer, out } = asking(bridge, 60_000)
  await settle()
  owner.send({ type: 'no_taker', id: owner.questions()[0].id })
  assert.equal(await answer, null)
  assert.equal(out.why, 'no_taker')
  assert.ok((out.ms ?? Infinity) < 1000, 'at once, not after the minute')
  assert.equal(other.questions().length, 0, 'never sent to a session that says it cannot be sent one')

  // Alex told the meeting it couldn't reach the notes: a reply after that is late, and kept.
  owner.send({ type: 'reply', id: owner.questions()[0].id, spoken: 'In March.', request_id: 'r1' })
  assert.deepEqual(await acked(owner, 'r1'), { type: 'ack', request_id: 'r1', ok: false, late: true, why: 'no_taker', kept: true })
})

test('an older channel, which never says, counts as one that can be sent questions, and a session can say it again later', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const older = await link(port) // says hello with no can_push
  const later = await linkSaying(port, false)
  const owner = await linkSaying(port, false)
  t.after(() => [older, later, owner].forEach(s => s.ws.terminate()))
  owner.send({ type: 'claim' })
  await settle()

  const first = asking(bridge)
  await settle()
  owner.send({ type: 'no_taker', id: owner.questions()[0].id })
  await settle()
  assert.deepEqual([older.questions().length, later.questions().length], [1, 0])
  older.send({ type: 'no_taker', id: older.questions()[0].id })
  assert.equal(await first.answer, null)
  assert.equal(first.out.why, 'no_taker')

  // The other session can be sent questions now (OpenCode once it knows the owner's session): it is tried too.
  later.send({ type: 'hello', can_push: true })
  await settle()
  const second = asking(bridge)
  await settle()
  owner.send({ type: 'no_taker', id: owner.questions()[1].id })
  await settle()
  assert.equal(later.questions().length, 1)
  later.send({ type: 'reply', id: later.questions()[0].id, spoken: 'From later.' })
  assert.deepEqual(await second.answer, { spoken: 'From later.', detail: undefined })
})

test('a question sent to every session ends at once only when all of them say they cannot take it', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const a = await linkSaying(port, false)
  const b = await linkSaying(port, false)
  t.after(() => [a, b].forEach(s => s.ws.terminate()))
  let settled = false
  const { answer, out } = asking(bridge)
  void answer.then(() => (settled = true))
  await settle()
  const id = a.questions()[0].id
  a.send({ type: 'no_taker', id })
  a.send({ type: 'no_taker', id }) // said twice by the same session
  b.send({ type: 'no_taker', id: 'some-other-question' })
  await settle()
  assert.equal(settled, false, 'b may still take it')
  b.send({ type: 'no_taker', id })
  assert.equal(await answer, null)
  assert.equal(out.why, 'no_taker')
})

test('the reason Alex stopped waiting is told: a timeout, or the meeting moving on', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const a = await linkSaying(port, true)
  t.after(() => a.ws.terminate())
  a.send({ type: 'claim' })
  await settle()
  const timedOut = asking(bridge, 30)
  assert.equal(await timedOut.answer, null)
  assert.equal(timedOut.out.why, 'timeout')
  const turn = new AbortController()
  let why: string | undefined
  const stopped = bridge.ask(question, 2000, turn.signal, w => (why = w))
  turn.abort()
  assert.equal(await stopped, null)
  assert.equal(why, 'stopped')
})

test('who the questions go to, for /health; and the log warns once a meeting has been on for a while and they reach nobody', async t => {
  const warned: string[] = []
  t.mock.method(console, 'warn', (line: string) => void warned.push(line))
  const bridge = new SessionBridge(quiet(), { unconfirmedAfterMs: 20 })
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  assert.equal(bridge.questionsGoTo, 'nobody')
  const s = await linkSaying(port, false, true)
  t.after(() => s.ws.terminate())
  assert.equal(bridge.questionsGoTo, 'unconfirmed')
  bridge.notify({ type: 'meeting_started', meeting: 'k1' })
  await settle(60)
  assert.equal(warned.length, 1)
  assert.match(warned[0], /Questions won't reach Sam's session.*--dangerously-load-development-channels server:zoom-meeting.*next_question.*Until then Alex says it can't reach Sam's notes\./)

  s.send({ type: 'claim', hold_until: Date.now() + 60_000 })
  await settle()
  assert.equal(bridge.questionsGoTo, 'meeting_assistant')
  s.send({ type: 'claim', hold_until: 0 })
  s.send({ type: 'hello', can_push: true })
  await settle()
  assert.equal(bridge.questionsGoTo, 'session')
  bridge.notify({ type: 'meeting_started', meeting: 'k2' })
  await settle(60)
  assert.equal(warned.length, 1, 'only while they reach nobody')
  s.send({ type: 'hello', can_push: false })
  await settle()
  assert.equal(bridge.questionsGoTo, 'nobody', "Codex's never can, and says so elsewhere")
})

test('a question is given up on after SESSION_ANSWER_SECONDS: 30 unless set', () => {
  assert.equal((new SessionBridge(quiet()) as any).answerMs, 30_000)
})

test('the only session asked goes away: told apart from an answer that did not come in time', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const s = await linkSaying(port, true)
  const { answer, out } = asking(bridge)
  await settle()
  s.ws.terminate()
  assert.equal(await answer, null)
  assert.equal(out.why, 'unlinked')
})

// --- An answer sent in parts ------------------------------------------------------------------------------------------
/** A bridge with a claimed session that has been asked the pilot question: part() sends a part and gives its ack. */
async function inParts(t: { after(fn: () => void): void }, options?: { partWaitMs?: number }, signal?: AbortSignal) {
  const { bridge, kept, wss, port } = keeping(undefined, options)
  const a = await link(port)
  t.after(() => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
  })
  a.send({ type: 'claim' })
  await settle()
  const answer = bridge.ask(pilot, 2000, signal)
  await settle()
  const id = a.questions()[0].id
  let n = 0
  const part = (spoken: string, more?: boolean, from = a) => {
    const request_id = `p${++n}`
    from.send({ type: 'reply', id, spoken, ...(more === undefined ? {} : { more }), request_id })
    return acked(from, request_id)
  }
  return { bridge, kept, port, a, answer, part }
}
const waitsForMore = (bridge: SessionBridge) => (bridge as any).rests.size as number

test('an answer sent in parts: each is handed on as it comes, and the last has nothing after it', async t => {
  const s = await inParts(t)
  assert.deepEqual(await s.part('On 3 March.', true), { type: 'ack', request_id: 'p1', ok: true })
  const first = await s.answer
  assert.equal(first?.spoken, 'On 3 March.', 'before the rest is written')
  assert.equal((await s.part('It takes two weeks.', true)).ok, true)
  assert.equal((await first!.next)?.spoken, 'It takes two weeks.')
  s.a.send({ type: 'reply', id: s.a.questions()[0].id, spoken: '', detail: 'Kick-off at 10.' })
  assert.deepEqual(await wholeAnswer(first!), { spoken: 'On 3 March. It takes two weeks.', detail: 'Kick-off at 10.' })
  assert.equal(waitsForMore(s.bridge), 0)
  assert.deepEqual(s.kept, [], 'the session keeps what came in time itself')
  assert.match((await s.part('One more.')).note, /not waiting for that answer/)
})

test('the next part comes too late, or its session goes: Alex stops waiting, and what still comes is kept, each part', async t => {
  const s = await inParts(t, { partWaitMs: 60 })
  await s.part('On 3 March.', true)
  assert.equal(await (await s.answer)!.next, null)
  assert.deepEqual(await s.part('It takes two weeks.', true), { type: 'ack', request_id: 'p2', ok: false, late: true, why: 'rest', kept: true })
  assert.equal((await s.part('It ends on the 17th.')).kept, true)
  assert.deepEqual(s.kept.map(k => k.answer.spoken), ['It takes two weeks.', 'It ends on the 17th.'])

  const u = await inParts(t)
  await u.part('On 3 March.', true)
  u.a.ws.close()
  assert.equal(await (await u.answer)!.next, null, 'at once, not after its wait')
})

test('the turn stops between two parts: the rest still comes, for the meeting to keep', async t => {
  const turn = new AbortController()
  const s = await inParts(t, undefined, turn.signal)
  await s.part('On 3 March.', true)
  const { next } = (await s.answer)!
  turn.abort()
  const late = { type: 'ack', ok: false, late: true, why: 'stopped', kept: true }
  assert.deepEqual(await s.part('It takes two weeks.', true), { ...late, request_id: 'p2' }, 'and the session is told that it is not said')
  const second = (await next)!
  assert.deepEqual([second.spoken, second.late], ['It takes two weeks.', true])
  assert.deepEqual(await s.part('It ends on the 17th.'), { ...late, request_id: 'p3' })
  assert.equal((await second.next)?.spoken, 'It ends on the 17th.')
  assert.deepEqual(s.kept.map(k => k.answer.spoken), ['It takes two weeks.', 'It ends on the 17th.'], 'each once')
  assert.equal(waitsForMore(s.bridge), 0)
})

test('only the session that sent the first part goes on with it, and no more parts than Alex takes', async t => {
  const s = await inParts(t)
  const b = await link(s.port)
  await s.part('Part 1.', true)
  const other = await s.part('From another session.', true, b)
  assert.equal(other.ok, false)
  assert.equal(other.late, undefined)
  for (let i = 2; i < MAX_PARTS; i++) assert.equal((await s.part(`Part ${i}.`, true)).note, undefined)
  assert.match((await s.part(`Part ${MAX_PARTS}.`, true)).note, /that is the last part Alex takes/)
  const { spoken } = await wholeAnswer((await s.answer)!)
  assert.equal(spoken.match(/Part/g)!.length, MAX_PARTS)
  assert.equal(waitsForMore(s.bridge), 0)
})

test('Alex is asked to leave between two parts: no word of the question or its answer stays', async t => {
  const s = await inParts(t)
  await s.part('On 3 March.', true)
  s.bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '', questions: [], minutes_file: '' })
  assert.equal(await (await s.answer)!.next, null)
  assert.deepEqual(held(s.bridge), [''])
  assert.equal((await s.part('It takes two weeks.')).kept, false)
  assert.deepEqual(s.kept, [])
})

// --- Late answers in the chat, and sessions that may not get what they are sent ---------------------------------------
/** A bridge with a claimed session whose question has timed out, and what is posted late. chat: whether the chat takes it. */
async function lateToChat(t: { after(fn: () => void): void }, chat: () => Promise<boolean> | null = async () => true) {
  const posted: SessionAnswer[] = []
  const bridge = new SessionBridge(
    { ...quiet(), lateAnswer: () => ({ ok: true }), postLate: (_meeting, _question, answer) => (posted.push(answer), chat()) },
    { partWaitMs: 80 },
  )
  const { wss, port } = serve(bridge)
  const a = await link(port)
  t.after(() => (a.ws.terminate(), wss.close()))
  a.send({ type: 'claim' })
  await settle()
  await bridge.ask(pilot, 20)
  await settle(20)
  let n = 0
  const reply = async (part: object) => {
    a.send({ type: 'reply', id: a.questions()[0].id, request_id: `p${++n}`, ...part })
    return acked(a, `p${n}`)
  }
  return { bridge, posted, reply }
}

test('a late answer in parts whose last part never comes is posted all the same, once, and what still comes after it on its own', async t => {
  const s = await lateToChat(t)
  assert.equal((await s.reply({ spoken: 'On 3 March.', more: true })).posted, undefined)
  await settle(30)
  await s.reply({ spoken: 'At ten.', more: true })
  assert.deepEqual(s.posted, [])
  await settle(150)
  assert.deepEqual(s.posted, [{ spoken: 'On 3 March. At ten.' }])
  assert.equal((await s.reply({ spoken: 'In room 4.' })).posted, true)
  await settle(150)
  assert.deepEqual(s.posted.slice(1), [{ spoken: 'In room 4.' }])

  const empty = await lateToChat(t)
  await empty.reply({ spoken: 'On 3 March.', more: true })
  await settle(150)
  assert.equal((await empty.reply({ spoken: '' })).posted, undefined, 'only the word that it is over')
  assert.equal(empty.posted.length, 1)
})

test('the parts of a late answer go when the meeting is one Alex was asked to leave: nothing of them is posted', async t => {
  const s = await lateToChat(t)
  await s.reply({ spoken: 'On 3 March.', more: true })
  s.bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '', questions: [], minutes_file: '' })
  assert.doesNotMatch(JSON.stringify([...(s.bridge as any).expired.values()].map(({ timer: _, ...e }: any) => e)), /March/)
  await settle(150)
  assert.deepEqual(s.posted, [])
})

test('the session hears that its late answer is in the chat only when the chat took it', async t => {
  const failed = await (await lateToChat(t, async () => false)).reply({ spoken: 'On 3 March.' })
  assert.deepEqual([failed.kept, failed.posted, failed.note], [true, undefined, 'The meeting chat did not take it.'])
  const broken = await (await lateToChat(t, () => Promise.reject(new Error('no chat')))).reply({ spoken: 'On 3 March.' })
  assert.deepEqual([broken.kept, broken.posted], [true, undefined])
  const unwanted = await (await lateToChat(t, () => null)).reply({ spoken: 'On 3 March.' })
  assert.deepEqual([unwanted.kept, unwanted.posted, unwanted.note], [true, undefined, undefined])
})

test('a session that may not get events is asked to check while a meeting is on whose questions reach nobody, and not otherwise', async t => {
  const checks = (s: { got: any[] }) => s.got.filter(m => m.type === 'check_events').map(m => m.meeting)
  const bridge = new SessionBridge(quiet(), { unconfirmedAfterMs: 20 })
  const { wss, port } = serve(bridge)
  t.after(() => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
  })
  const codex = await linkSaying(port, false)
  codex.send({ type: 'claim' })
  const idle = await linkSaying(port, false, true)
  assert.deepEqual(checks(idle), [], 'no meeting is on')
  bridge.notify({ type: 'meeting_started', meeting: 'k1' })
  await settle(80)
  assert.equal(idle.got.some(m => m.type === 'meeting_started'), false, 'that went to the active session')
  assert.deepEqual([checks(codex), checks(idle)], [[], ['k1']])
  const joined = await linkSaying(port, false, true)
  await settle(150)
  assert.deepEqual(checks(joined), ['k1'], 'linked during the meeting')
  assert.deepEqual(checks(idle), ['k1'], 'once is enough')
  idle.send({ type: 'hello', can_push: true })
  await settle()
  const later = await linkSaying(port, false, true)
  assert.deepEqual(checks(later), [], 'the questions reach a session')
  later.ws.terminate()
  idle.ws.terminate()
  bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '/t.md', questions: [], minutes_file: '' })
  await settle()
  const after = await linkSaying(port, false, true)
  assert.deepEqual(checks(after), [], 'the meeting is over')
})

test('a question nobody can take goes to a session that may not get it as well, and the meeting does not wait for that', async t => {
  const bridge = new SessionBridge(quiet())
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  const maybe = await linkSaying(port, false, true)
  const codex = await linkSaying(port, false)
  t.after(() => [maybe, codex].forEach(s => s.ws.terminate()))
  codex.send({ type: 'claim' })
  await settle()
  const { answer, out } = asking(bridge)
  await settle()
  codex.send({ type: 'no_taker', id: codex.questions()[0].id })
  assert.equal(await answer, null)
  assert.equal(out.why, 'no_taker')
  await settle()
  assert.deepEqual(maybe.questions().map(m => m.question), ['status?'])
})

test('a late answer in the chat is one session\'s: what another sends of its own is kept, and never mixed in', async t => {
  const posted: string[] = []
  const kept: string[] = []
  const bridge = new SessionBridge(
    { ...quiet(), lateAnswer: (_m, _q, answer) => (kept.push(answer.spoken), { ok: true }), postLate: async (_m, _q, answer) => (posted.push(answer.spoken), true) },
    { partWaitMs: 5000 },
  )
  const { wss, port } = serve(bridge)
  const a = await linkSaying(port, false)
  const b = await linkSaying(port, false)
  t.after(() => ([a, b].forEach(s => s.ws.terminate()), wss.close()))
  await bridge.ask(pilot, 40) // nobody has claimed the questions: both get it
  await settle()
  const id = a.questions()[0].id
  assert.equal(b.questions()[0].id, id)
  const say = async (s: typeof a, spoken: string, more: boolean) => {
    s.send({ type: 'reply', id, spoken, more, request_id: spoken })
    return acked(s, spoken)
  }
  await say(a, 'It is two million.', true)
  await say(b, 'I found it in the plan.', true)
  assert.deepEqual([(await say(b, 'It is 1.8 million.', false)).posted, posted.length], [undefined, 0])
  assert.equal((await say(a, 'Half is spent.', false)).posted, true)
  assert.deepEqual(posted, ['It is two million. Half is spent.'])
  assert.deepEqual(kept, ['It is two million.', 'I found it in the plan.', 'It is 1.8 million.', 'Half is spent.'])
})

test('two parts of a stopped answer that come together: nobody waits for the last one again', async t => {
  const turn = new AbortController()
  const s = await inParts(t, undefined, turn.signal)
  await s.part('On 3 March.', true)
  const { next } = (await s.answer)!
  turn.abort()
  const link = [...(s.bridge as any).links][0]
  const id = s.a.questions()[0].id
  const send = (spoken: string, more: boolean) => link.ws.emit('message', Buffer.from(JSON.stringify({ type: 'reply', id, spoken, more })))
  send('It takes two weeks.', true)
  send('It ends on the 17th.', false)
  const second = (await next)!
  assert.equal((await Promise.race([second.next, settle(200)]) as SessionAnswer | undefined)?.spoken, 'It ends on the 17th.')
  assert.equal(waitsForMore(s.bridge), 0)
})

test('a session that links during a meeting and takes its questions is not asked to check; and a meeting that is over warns of nothing', async t => {
  const warned: string[] = []
  t.mock.method(console, 'warn', (line: string) => void warned.push(line))
  const bridge = new SessionBridge(quiet(), { unconfirmedAfterMs: 350 })
  const { wss, port } = serve(bridge)
  t.after(() => wss.close())
  bridge.notify({ type: 'meeting_started', meeting: 'k1' })
  const s = await link(port)
  t.after(() => s.ws.terminate())
  s.send({ type: 'hello', can_push: false, unconfirmed: true })
  await settle(20)
  s.send({ type: 'claim', hold_until: Date.now() + 60_000 })
  await settle(200)
  assert.deepEqual(s.got.filter(m => m.type === 'check_events'), [])
  s.send({ type: 'claim', hold_until: 0 })
  bridge.notify({ type: 'meeting_ended', meeting: 'k1', transcript_file: '/t.md', questions: [], minutes_file: '' })
  bridge.notify({ type: 'meeting_started', meeting: 'k2' })
  bridge.notify({ type: 'meeting_ended', meeting: 'k2', transcript_file: '/t.md', questions: [], minutes_file: '' })
  await settle(400)
  assert.deepEqual(warned, [])
})

test('the talk of a meeting goes only to a session whose meeting-assistant is taking the questions, and share_view moves no questions', async t => {
  const shared: unknown[] = []
  const { bridge, linked } = served(t, {
    shareView: (view, meeting) => {
      shared.push([view, meeting])
      if (view.about === 'broken') throw new Error('no such luck')
      return { ok: view.about === 'the launch', note: 'a note' }
    },
  })
  const y = await linked()
  const x = await linked()
  assert.equal(bridge.talk('m', 1, 'Speaker: hello'), false, 'nobody has claimed the questions')
  y.send({ type: 'claim' })
  await settle()
  assert.equal(bridge.talk('m', 1, 'Speaker: hello'), false, 'no assistant is waiting: each piece would start a turn of the session')
  y.send({ type: 'claim', hold_until: Date.now() + 5000 })
  await settle()
  assert.equal(bridge.talk('m', 1, 'Speaker: hello', { about: 'x', outcome: 'said' }), true)
  x.send({ type: 'share_view', request_id: 's1', about: 'the launch', spoken: 'June is safer.', detail: ' ', heard: 1, meeting: 'm' })
  x.send({ type: 'share_view', request_id: 's2', about: 'other', spoken: 'x', detail: 'More.' })
  x.send({ type: 'share_view', request_id: 's3', about: 'broken', spoken: 'x' })
  await settle()
  assert.deepEqual(y.got.filter(m => m.type === 'talk'), [{ type: 'talk', meeting: 'm', n: 1, text: 'Speaker: hello', view: { about: 'x', outcome: 'said' } }])
  assert.deepEqual(x.got.filter(m => m.type === 'talk'), [])
  assert.deepEqual(shared.slice(0, 2), [
    [{ about: 'the launch', spoken: 'June is safer.', heard: 1 }, 'm'],
    [{ about: 'other', spoken: 'x', detail: 'More.', heard: 0 }, undefined],
  ])
  assert.deepEqual(
    x.got.filter(m => m.type === 'ack').map(({ request_id, ok, note }) => [request_id, ok, note]),
    [['s1', true, 'a note'], ['s2', false, 'a note'], ['s3', false, 'no such luck']],
  )
  void bridge.ask(question, 100)
  await settle()
  assert.deepEqual([y.questions().length, x.questions().length], [1, 0])

  // Two sessions, each with an assistant for a meeting of its own: each gets its own meeting's talk, whoever claimed last.
  y.send({ type: 'claim', hold_until: Date.now() + 5000, meetings: ['m'] })
  x.send({ type: 'claim', hold_until: Date.now() + 5000, meetings: ['m2'] })
  await settle()
  assert.deepEqual(['m', 'm2', 'm3'].map(meeting => bridge.talk(meeting, 2, `Speaker: in ${meeting}`)), [true, true, false])
  await settle()
  const texts = (link: typeof x) => link.got.filter(m => m.type === 'talk' && m.n === 2).map(m => m.text)
  assert.deepEqual([texts(y), texts(x)], [['Speaker: in m'], ['Speaker: in m2']])
  // The end of a meeting goes to the session the questions go to; one that had its talk lets that go.
  bridge.notify({ type: 'meeting_ended', meeting: 'm', transcript_file: '', questions: [] } as never)
  await settle()
  assert.deepEqual(y.got.filter(m => m.type === 'talk_over').map(m => m.meeting), ['m'])
  assert.deepEqual(x.got.filter(m => m.type === 'talk_over'), [])
})
