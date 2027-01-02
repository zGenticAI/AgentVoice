// The expressions of the voice, with Eleven v4 Turbo: a chuckle or a surprised tone, which Claude writes in brackets and only
// the voice is ever told of.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'

// As .env would set them, before anything reads them.
process.env.VOICE_MODEL = 'v4-turbo'
process.env.VOICE_EXPRESSIONS = ''
process.env.HUMOUR = ''
process.env.CHAT_DETAILS = ''
const { ASK_TOOL_NAME, Brain, lightReplyPrompt, systemPrompt } = await import('../src/brain/brain.ts')
const { DETAILS_TOOL_NAME } = await import('../src/brain/details.ts')
const { EXPRESSIONS, LAUGH_GAP_MS, expressed, noteToSelf } = await import('../src/brain/expressions.ts')
const { spoken } = await import('../src/brain/spoken.ts')
const { VOICE_MODELS, config, voiceExpressionsSetting } = await import('../src/config.ts')
const { JOIN_LINE } = await import('../src/consent.ts')
const { LineCache } = await import('../src/pipeline/line-cache.ts')
const { MeetingSession } = await import('../src/pipeline/session.ts')
const { closeSpare } = await import('../src/pipeline/tts-dialogue.ts')
const { synthesize } = await import('../src/pipeline/tts.ts')

const SAM = { name: 'Alex', owner: 'Sam', ownerFull: 'Sam Rivera', company: 'Acme' }
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(5)
  assert.ok(done(), 'in time')
}

test('VOICE_EXPRESSIONS: on with v4 Turbo unless it is 0 or false, and never with Flash', () => {
  const warned: string[] = []
  const read = (raw: string, model: string = VOICE_MODELS['v4-turbo']) => voiceExpressionsSetting(raw, model, m => void warned.push(m))
  assert.deepEqual(['', '1', 'TRUE', '0', ' False '].map(v => read(v)), [true, true, true, false, false])
  assert.deepEqual([read('', VOICE_MODELS.flash), read('0', VOICE_MODELS.flash)], [false, false])
  assert.deepEqual(warned, [])
  assert.equal(read('off'), true)
  assert.match(warned.pop()!, /VOICE_EXPRESSIONS=off is not 0 or false/)
  assert.equal(read('1', VOICE_MODELS.flash), false)
  assert.match(warned.pop()!, /does nothing without VOICE_MODEL=v4-turbo/)
  assert.equal(config.voiceExpressions, true)
})

test('a sentence is its words and the expression it opens with: nothing else in brackets directs the voice', () => {
  assert.deepEqual(expressed('[chuckles] Fair point.'), { text: 'Fair point.', tone: 'chuckles' })
  assert.deepEqual(expressed(' [ Surprised ]That moved to May?'), { text: 'That moved to May?', tone: 'surprised' })
  assert.deepEqual(expressed('Fair point [chuckles].'), { text: 'Fair point.' })
  assert.deepEqual(expressed('[chuckles] [excited] It [laughs] works.'), { text: 'It works.', tone: 'chuckles' })
  assert.deepEqual(expressed('[whispers] It is secret.'), { text: 'It is secret.' }, 'one that is not of the list is not read out either')
  assert.deepEqual(expressed('[warmly, half-laughing] Hello.'), { text: 'Hello.' })
  for (const words of ['[Q3] The plan [draft] is ready.', '[tentative] 4 May.', '[draft] stays in the title.', '[soft launch] is in May.', '[redacted] is the client.']) assert.deepEqual(expressed(words), { text: words })
  assert.deepEqual(expressed('[curious](https://acme.example) has it.'), { text: '[curious](https://acme.example) has it.' })
  assert.deepEqual(expressed('[laughs] Bien !'), { text: 'Bien !', tone: 'laughs' })
  for (const e of EXPRESSIONS) assert.equal(spoken(`[${e}] In May.`), 'In May.', "nor is one from the owner's session")
})

test('Claude is told of them only where the voice has them, and of laughs only where it may take a joke', () => {
  const rules = (o: object) => systemPrompt(SAM, undefined, { pack: null, ...o })
  const both = rules({ humour: true, expressive: true })
  for (const e of EXPRESSIONS) assert.ok(both.includes(`[${e}]`), e)
  assert.match(both, /never more than one in an answer/)
  const plain = rules({ humour: false, expressive: true })
  assert.match(plain, /\[surprised\]/)
  assert.doesNotMatch(plain, /\[chuckles\]|\[laughs\]|Laugh only/)
  for (const humour of [true, false]) assert.doesNotMatch(rules({ humour }), /square brackets|\[surprised\]|expressions below/)
  assert.match(lightReplyPrompt(SAM, null, true), /you may start the line with \[chuckles\]/)
  assert.doesNotMatch(lightReplyPrompt(SAM, null), /chuckles/)
})

/** What the brain gives for these words of Claude's, streamed. */
async function answer(words: string, opts: object = {}, tools: object[] = []) {
  const client = { messages: { stream: () => {
    const on: ((delta: string) => void)[] = []
    return {
      on: (_: string, f: (delta: string) => void) => void on.push(f),
      finalMessage: async () => {
        await sleep(1)
        for (const piece of words.match(/[^]{1,5}/g) ?? []) on.forEach(f => f(piece))
        return { content: tools, stop_reason: 'end_turn' }
      },
    }
  } } }
  const events: object[] = []
  for await (const { kind, ...rest } of new Brain(client as never).respond({ transcript: '', latest: 'Alex?', brief: '', humour: true, signal: new AbortController().signal, ...opts })) events.push(rest)
  return events
}

test("an answer has one expression at most, none in the chat, and no laugh where jokes are off", async () => {
  assert.deepEqual(await answer('[surprised] It moved? [excited] Then we have May. [chuckles] Good.'), [{ text: 'It moved?', tone: 'surprised' }, { text: 'Then we have May.' }, { text: 'Good.' }])
  assert.deepEqual(await answer('[chuckles]\nFair point.'), [{ text: 'Fair point.', tone: 'chuckles' }])
  assert.deepEqual(await answer('[thoughtful]'), [], 'an expression alone is no answer')
  assert.deepEqual(await answer('[laughs] In May.', { humour: false }), [{ text: 'In May.' }])
  assert.deepEqual(await answer('[curious] Which one?', { humour: false }), [{ text: 'Which one?', tone: 'curious' }])
  for (const chat of [{ typed: true }, { posted: true }]) assert.deepEqual(await answer('[surprised] In May.', chat), [{ text: 'In May.' }])
  const tool = { type: 'tool_use', name: DETAILS_TOOL_NAME, input: { details: '[excited] 4 May: start', source: 'brief' } }
  assert.deepEqual((await answer('In May.', {}, [tool])).at(-1), { text: '4 May: start', source: 'brief' })
  const handed = (question: string) => answer('', {}, [{ type: 'tool_use', name: ASK_TOOL_NAME, input: { question } }])
  assert.deepEqual(await handed('[curious] When is the launch?'), [{ question: 'When is the launch?' }])
  assert.deepEqual(await handed('[curious]'), [])
})

test('what Claude writes to itself about how it writes is never said, nor anything twice after it', async () => {
  // As heard in a meeting, when a joke had its expression in the middle of a sentence.
  const noted = "Why did the bot cross the road? It was [chuckles] told to. Wait, expression must be at start of sentence. Let me rewrite. Why did the bot cross the road? [chuckles] Someone told it to."
  assert.deepEqual(await answer(noted), [{ text: 'Why did the bot cross the road?' }, { text: 'It was told to.' }, { text: 'Someone told it to.', tone: 'chuckles' }])
  for (const note of ['The tag has to be at the beginning of the sentence.', "I'll redo that properly.", 'Oops, let me rewrite it:', 'Actually, I need to restart.']) assert.equal(noteToSelf(note), true, note)
  for (const said of ['Let me rewrite the intro and send it to Sam.', "I'll redo the numbers on Monday.", 'We should restart the service at the start of the sentence review.', 'Wait, the launch moved to May.', 'The price tag goes at the start of the list.', 'I have to restart it after the update.']) {
    assert.equal(noteToSelf(said), false, said)
  }
})

test('v4 Turbo is given the expression before the line, and any other bracket is still taken out', async t => {
  for (const [key, value] of [['ELEVENLABS_VOICE_ID', 'test-voice'], ['ELEVENLABS_API_KEY', 'test-key']]) {
    const was = process.env[key]
    process.env[key] = value
    t.after(() => (was === undefined ? delete process.env[key] : (process.env[key] = was)))
  }
  const texts: string[] = []
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  server.on('connection', ws => ws.on('message', data => {
    const msg = JSON.parse(String(data))
    if (msg.inputs) texts.push(msg.inputs[0].text)
    if (msg.close_socket) ws.send(JSON.stringify({ audio: 'AAE=' }), () => ws.send(JSON.stringify({ is_final: true })))
  }))
  await new Promise(r => server.once('listening', r))
  t.after(() => (closeSpare(), server.close()))
  const connect = () => new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const say = async (text: string, tone?: 'chuckles') => {
    for await (const _ of synthesize(text, undefined, VOICE_MODELS['v4-turbo'], { connect, tone, voice: {}, language: 'en' })) void _
  }
  await say('Fair point.', 'chuckles')
  await say('The [shouting] plan [chuckles].')
  assert.deepEqual(texts, ['[chuckles] Fair point.', 'The shouting plan chuckles .'])
  // Flash would read it out, so it is never sent it.
  let sent = ''
  const fetch = (async (_url: string, init: { body: string }) => ((sent = init.body), new Response(new Uint8Array([0, 1])))) as never
  for await (const _ of synthesize('Fair point.', undefined, VOICE_MODELS.flash, { fetch, tone: 'chuckles', voice: {}, language: 'en' })) void _
  assert.equal(JSON.parse(sent).text, 'Fair point.')
})

test('the kept lines pass an expression on with what they do not keep, and none with what they do', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'expressions-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const made: [string, string | undefined][] = []
  const cache = new LineCache({ dir, lines: ['One moment.'], voiceKey: 'v', synth: async function* (text, _signal, _previous, tone) { made.push([text, tone]); yield Buffer.from([0, 1]) } })
  for (const text of ['One moment.', 'Fair point.']) for await (const _ of cache.speak(text, undefined, undefined, 'chuckles')) void _
  assert.deepEqual(made, [['One moment.', undefined], ['Fair point.', 'chuckles']])
})

class FakeSocket extends EventEmitter {
  readyState = 1
  send() {}
  close() { this.readyState = 3 }
}
class FakeFlux extends EventEmitter {
  send() {}
  close() { setImmediate(() => this.emit('close', 1000, '')) }
  says(transcript: string) { this.emit('turn', { type: 'TurnInfo', event: 'EndOfTurn', turn_index: 0, transcript }) }
}

test('in a meeting only the voice hears of it: a light line may chuckle, and laughs are a minute apart', async t => {
  t.mock.method(console, 'log', () => {})
  const flux = new FakeFlux()
  const said: [string, string | undefined][] = []
  let now = 1_000_000
  let tone: 'laughs' | 'curious' = 'laughs'
  let light = '"[chuckles] I would have to run that past Sam."'
  let broken = false
  const session = new MeetingSession(new FakeSocket() as never, { meetingKey: `expressions-${process.pid}`, botId: 'bot-e' }, {
    brain: {
      async *respond() { yield { kind: 'say', text: 'It is Friday.', tone } },
      lightReply: async () => light,
    } as never,
    bridge: { ask: async () => null, notify() {} } as never,
    brief: () => '',
    flux: () => flux as never,
    speak: async function* (text, _signal, _previous, given) { said.push([text, given]); if (broken) throw new Error('no sound'); yield Buffer.from([0, 1]) },
    recall: { sendChat: async () => {}, leaveCall: async () => {}, deleteMedia: async () => true, howBotEnded: async () => ({ kind: 'ended', sub_code: 'x' }) as const },
    writeMinutes: async () => Promise.reject(new Error('no minutes in these tests')),
    greetDelayMs: 0,
    clock: () => now,
  })
  t.after(() => session.transcript.delete())
  await until(() => said.length === 1)
  now += 60_000
  await until(() => session.consentDone)
  assert.deepEqual(said.splice(0), [[JOIN_LINE, undefined]])
  const says = async (line: string) => {
    flux.says(line)
    await until(() => said.length === 1)
    await sleep(20)
    now += 5_000
    return said.splice(0)[0]
  }
  assert.deepEqual(await says("Alex, you're hired!"), ['I would have to run that past Sam.', 'chuckles'])
  assert.deepEqual(await says('Alex, what day is it?'), ['It is Friday.', undefined], 'not another so soon')
  tone = 'curious'
  assert.deepEqual(await says('Alex, what day is it?'), ['It is Friday.', 'curious'], 'any other may')
  now += LAUGH_GAP_MS
  light = '[chuckles]\nAt least I am cheap.'
  assert.deepEqual(await says("Alex, you're hired!"), ['At least I am cheap.', 'chuckles'], 'an expression on a line of its own')
  now += LAUGH_GAP_MS
  tone = 'laughs'
  t.mock.method(console, 'error', () => {})
  broken = true
  flux.says('Alex, what day is it?')
  await until(() => said.length >= 1)
  await sleep(50)
  broken = false
  assert.deepEqual(said.splice(0)[0], ['It is Friday.', 'laughs'])
  now += 5_000
  assert.deepEqual(await says('Alex, what day is it?'), ['It is Friday.', 'laughs'], 'one that nobody heard does not count')
  const transcript = session.transcript.recent()
  assert.match(transcript, /run that past Sam/)
  assert.doesNotMatch(transcript, /\[(?:chuckles|curious|laughs)\]/)
})
