// The voice: which ElevenLabs model it is made with (VOICE_MODEL), v4 Turbo's websocket against a server of the test's own,
// and the warning for a voice ElevenLabs is about to withdraw.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { VOICE_MODELS, voiceModelSetting, voiceSettingsFor } from '../src/config.ts'
import { defaultVoiceProblem } from '../src/default-voices.ts'
import { defaultVoiceKey } from '../src/pipeline/line-cache.ts'
import { type TtsOptions, synthesize } from '../src/pipeline/tts.ts'
import { type DialogueVoice, closeSpare, dialogue, dialogueUrl, withoutDirections } from '../src/pipeline/tts-dialogue.ts'

const V4 = VOICE_MODELS['v4-turbo']
const TEXT = 'The Acme pilot starts in March.'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await sleep(5)
  assert.ok(done(), 'in time')
}

interface Heard {
  url: string
  key: unknown
  messages: any[]
  closed: boolean
  ws: WebSocket
}

/** ElevenLabs' side: answer is called once a line's close_socket has come. refuse: the HTTP statuses of the first connections. */
async function elevenLabs(t: TestContext, answer: (line: Heard, n: number) => void, refuse: number[] = []) {
  const lines: Heard[] = []
  let asked = 0
  const server = new WebSocketServer({
    port: 0, host: '127.0.0.1',
    verifyClient: (_info: unknown, done: (ok: boolean, code?: number, message?: string) => void) => {
      const code = refuse[asked++]
      code ? done(false, code, `{"detail":{"status":"quota_exceeded","message":"about ${TEXT}"}}`) : done(true)
    },
  })
  server.on('connection', (ws, req: IncomingMessage) => {
    const line: Heard = { url: req.url!, key: req.headers['xi-api-key'], messages: [], closed: false, ws }
    lines.push(line)
    ws.on('message', data => {
      const msg = JSON.parse(String(data))
      line.messages.push(msg)
      if (msg.close_socket) answer(line, lines.filter(l => l.messages.some(m => m.close_socket)).length)
    })
    ws.on('close', () => (line.closed = true))
  })
  await new Promise(r => server.once('listening', r))
  t.after(() => {
    closeSpare()
    for (const ws of server.clients) ws.terminate()
    server.close()
  })
  const at = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  const connect = (url: string, key: string) => new WebSocket(url.replace('wss://api.elevenlabs.io', at), { headers: { 'xi-api-key': key } })
  return { lines, connect, asked: () => asked }
}

const audio = (...bytes: number[]) => JSON.stringify({ audio: Buffer.from(bytes).toString('base64') })
const FINAL = JSON.stringify({ is_final: true })
const well = ({ ws }: Heard) => (ws.send(audio(1, 2, 3)), ws.send(audio(4, 5, 6)), ws.send(FINAL), ws.close())

function settings(t: TestContext): string[] {
  for (const [key, value] of [['ELEVENLABS_VOICE_ID', 'test-voice'], ['ELEVENLABS_API_KEY', 'test-key']]) {
    const was = process.env[key]
    process.env[key] = value
    t.after(() => (was === undefined ? delete process.env[key] : (process.env[key] = was)))
  }
  const logged: string[] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => void logged.push(args.join(' ')))
  return logged
}

async function say(connect: TtsOptions['connect'], opts: TtsOptions & { signal?: AbortSignal; text?: string } = {}): Promise<Buffer> {
  const { signal, text = TEXT, ...rest } = opts
  const pieces: Buffer[] = []
  for await (const piece of synthesize(text, signal, V4, { connect, voice: {}, language: 'en', retryWaitMs: 5, ...rest })) pieces.push(piece)
  return Buffer.concat(pieces)
}

test('VOICE_MODEL: Flash unless it names v4 Turbo, which has no speed; each model has its own kept lines', () => {
  const warned: string[] = []
  const warn = (m: string) => void warned.push(m)
  assert.deepEqual(['', 'flash', ' V4-Turbo ', 'eleven_v4_turbo', 'eleven_flash_v2_5'].map(v => voiceModelSetting(v, warn)), [VOICE_MODELS.flash, VOICE_MODELS.flash, V4, V4, VOICE_MODELS.flash])
  assert.deepEqual(warned, [])
  assert.equal(voiceModelSetting('v5', warn), VOICE_MODELS.flash)
  assert.match(warned.pop()!, /VOICE_MODEL=v5 is not one of flash, v4-turbo/)
  assert.deepEqual(voiceSettingsFor(VOICE_MODELS.flash, { speed: 1.1, stability: 0.4 }, warn), { speed: 1.1, stability: 0.4 })
  assert.deepEqual(voiceSettingsFor(V4, { stability: 0.4 }, warn), { stability: 0.4 })
  assert.deepEqual(warned, [])
  assert.deepEqual(voiceSettingsFor(V4, { speed: 1.1, stability: 0.4 }, warn), { stability: 0.4 })
  assert.match(warned[0], /VOICE_SPEED does nothing with VOICE_MODEL=v4-turbo/)
  assert.ok(defaultVoiceKey({}, VOICE_MODELS.flash).endsWith('|eleven_flash_v2_5|pcm_16000'), 'the audio kept until now is still good')
  assert.notEqual(defaultVoiceKey({}, V4), defaultVoiceKey({}, VOICE_MODELS.flash))
})

test('v4 Turbo: the voice, then the line, then close_socket; whole samples come back, and brackets never direct the voice', async t => {
  settings(t)
  const { lines, connect } = await elevenLabs(t, well)
  assert.deepEqual([...(await say(connect, { voice: { stability: 0.4, speed: 1.1 }, language: 'de', text: 'The [draft] plan [shouting] is ready.', previous: 'Before.' }))], [1, 2, 3, 4, 5, 6])
  const [line] = lines
  assert.equal(line.url, '/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=pcm_16000&language_code=de')
  assert.equal(line.key, 'test-key')
  assert.deepEqual(line.messages, [
    { voices: ['test-voice'], voice_settings: { stability: 0.4 } },
    { inputs: [{ text: 'The draft plan shouting is ready.', voice_id: 'test-voice' }] },
    { close_socket: true },
  ])
  await say(connect)
  assert.deepEqual(lines[1].messages[0], { voices: ['test-voice'] })
  assert.equal(lines.length, 2, 'no connection is kept ready unless asked')
  assert.equal(withoutDirections('Plain.'), 'Plain.')
  const voice: DialogueVoice = { voiceId: 'v', key: 'secret', model: V4, language: '', zeroRetention: true }
  assert.equal(dialogueUrl(voice), 'wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=pcm_16000&enable_logging=false')
})

test('v4 Turbo: a line that fails before any sound is asked for once more; a refusal is not, and the log never has the line', async t => {
  const logged = settings(t)
  const dropped = await elevenLabs(t, (line, n) => (n === 1 ? line.ws.terminate() : well(line)))
  assert.equal((await say(dropped.connect)).length, 6)
  const busy = await elevenLabs(t, well, [503])
  assert.equal((await say(busy.connect)).length, 6)
  const error = JSON.stringify({ message: `cannot say ${TEXT}`, error: 'system_busy', code: 1008 })
  const failing = await elevenLabs(t, line => line.ws.send(error))
  await assert.rejects(say(failing.connect), { message: 'ElevenLabs refused the line (system_busy)' })
  assert.equal(failing.lines.length, 2)
  assert.deepEqual(logged.map(l => l.replace(/\(\d+\)/, '(code)')), [
    '[tts] ElevenLabs closed the connection before the line was done (code): trying once more',
    '[tts] ElevenLabs 503 (quota_exceeded): trying once more',
    '[tts] ElevenLabs refused the line (system_busy): trying once more',
  ])
  const refused = await elevenLabs(t, well, [401, 401])
  await assert.rejects(say(refused.connect), { message: 'ElevenLabs 401 (quota_exceeded)' })
  assert.equal(refused.asked(), 1, 'a wrong key is as wrong the second time')
  const silent = await elevenLabs(t, () => {})
  await assert.rejects(say(silent.connect, { firstAudioMs: 40 }), /sent no audio in 0\.04 s/)
  assert.equal(silent.lines.length, 2)
  assert.ok(!logged.join().includes('Acme'))
})

test('v4 Turbo: one that fails partway is not said twice, nor waited for without end', async t => {
  const logged = settings(t)
  const cut = await elevenLabs(t, ({ ws }) => ws.send(audio(1, 2), () => ws.terminate()))
  await assert.rejects(say(cut.connect), /closed the connection before the line was done/)
  assert.equal(cut.lines.length, 1)
  const stalls = await elevenLabs(t, ({ ws }) => ws.send(audio(1, 2)))
  const voice: DialogueVoice = { voiceId: 'v', key: 'k', model: V4, language: '', zeroRetention: false }
  const got: number[] = []
  await assert.rejects(async () => {
    for await (const piece of dialogue(TEXT, voice, { signal: new AbortController().signal, connect: stalls.connect, gapMs: 40 })) got.push(piece.length)
  }, /stopped partway \(nothing for 0\.04 s\)/)
  assert.deepEqual(got, [2])
  assert.deepEqual(logged, [])
})

test('v4 Turbo: talked over, its connection closes at once, so the rest is not made', async t => {
  settings(t)
  const { lines, connect } = await elevenLabs(t, ({ ws }) => ws.send(audio(1, 2)))
  const stop = new AbortController()
  const speaking = (async () => {
    for await (const _ of synthesize(TEXT, stop.signal, V4, { connect, voice: {} })) setTimeout(() => stop.abort(), 10)
  })()
  await assert.rejects(speaking, { name: 'AbortError' })
  await until(() => lines[0].closed)
  assert.equal(lines.length, 1, 'and is not asked for again')
  // Stopped by whoever listens, without a signal.
  for await (const _ of synthesize(TEXT, undefined, V4, { connect, voice: {} })) break
  await until(() => lines[1].closed)
})

test('v4 Turbo: a connection is kept ready for the next line, for the same voice only, and a dead one costs one retry', async t => {
  settings(t)
  let stuck = false
  const { lines, connect } = await elevenLabs(t, line => (stuck ? (stuck = false) : well(line)))
  await say(connect, { keepSpare: true })
  await until(() => lines.length === 2 && lines[1].messages.length === 1)
  assert.deepEqual(lines[1].messages, [{ voices: ['test-voice'] }], 'nothing of the meeting on it')
  await say(connect)
  assert.equal(lines.length, 2, 'the second line took it')
  assert.equal(lines[1].messages.length, 3)
  // Another voice setting: not that one.
  await say(connect, { keepSpare: true })
  await until(() => lines.length === 4)
  await say(connect, { voice: { stability: 1 } })
  assert.equal(lines.length, 5)
  await until(() => lines[3].closed)
  // One that gives nothing: the second try is on a new connection.
  await say(connect, { keepSpare: true })
  await until(() => lines.length === 7 && lines[6].messages.length === 1)
  stuck = true
  assert.equal((await say(connect, { firstAudioMs: 60 })).length, 6)
  assert.equal(lines.length, 8)
  assert.equal(lines[6].messages.length, 3)
  await until(() => lines[6].closed)
})

test('a voice ElevenLabs is withdrawing is named, with what it suggests instead; any other is not', () => {
  const said = defaultVoiceProblem(' EXAVITQu4vr4xnSDxMaL ')
  assert.match(said, /^ELEVENLABS_VOICE_ID is Sarah, one of ElevenLabs' Default voices, which ElevenLabs says expire on 31 December 2026\./)
  assert.match(said, /Talia - Warm Soft Guide \(OZ0L6eISlOejga3XjDFt\), which needs a paid plan/)
  assert.match(said, /make-it-yours/)
  for (const id of [undefined, '', 'OZ0L6eISlOejga3XjDFt', 'constructor', 'test-voice']) assert.equal(defaultVoiceProblem(id), '')
})
