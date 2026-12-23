// What a meeting waits on: connections to Claude and ElevenLabs stay open between questions, a dead one doesn't hold an
// answer up, and a voice request that fails before any sound is made once more. Against a server of the test's own.
import { type TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import Anthropic from '@anthropic-ai/sdk'
import { Brain, REPLY_STARTS_MS } from '../src/brain/brain.ts'
import { keepingOpen } from '../src/live-fetch.ts'
import { synthesize } from '../src/pipeline/tts.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const TEXT = 'The Acme pilot starts in March.'
const AUDIO = Buffer.alloc(6400, 1)

type Handler = (res: http.ServerResponse, n: number) => void

/** A server that answers the nth request (from 1) with handler, and a fetch that sends every request to it. */
async function serve(t: TestContext, handler: Handler, inner: typeof fetch = keepingOpen()) {
  const seen = { requests: 0, connections: 0 }
  const server = http.createServer((req, res) => {
    req.resume().on('end', () => handler(res, ++seen.requests))
  })
  server.keepAliveTimeout = 60_000
  server.on('connection', () => seen.connections++)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(() => (server.closeAllConnections(), server.close()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return { seen, url, fetch: ((_: unknown, init?: RequestInit) => inner(url, init)) as typeof fetch }
}

/** The voice's settings, and what it logs. */
function voice(t: TestContext) {
  const saved = { key: process.env.ELEVENLABS_API_KEY, id: process.env.ELEVENLABS_VOICE_ID }
  process.env.ELEVENLABS_API_KEY = 'test-key'
  process.env.ELEVENLABS_VOICE_ID = 'test-voice'
  t.after(() => {
    for (const [name, value] of [['ELEVENLABS_API_KEY', saved.key], ['ELEVENLABS_VOICE_ID', saved.id]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const logged: string[] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => void logged.push(args.join(' ')))
  return logged
}

const spoken = async (fetch: typeof globalThis.fetch, signal?: AbortSignal, firstAudioMs = 2000) => {
  const pieces: Buffer[] = []
  for await (const piece of synthesize(TEXT, signal, undefined, { fetch, firstAudioMs, retryWaitMs: 5 })) pieces.push(piece)
  return Buffer.concat(pieces)
}

test('a connection is kept for the next request, and closed once it has been idle for too long', async t => {
  const kept = await serve(t, res => void res.end('ok'))
  // Longer than the 4 s after which Node's own fetch closes it.
  await (await kept.fetch('')).text()
  const brief = await serve(t, res => void res.end('ok'), keepingOpen(50))
  await (await brief.fetch('')).text()
  await sleep(5500)
  await (await kept.fetch('')).text()
  await (await brief.fetch('')).text()
  assert.deepEqual(kept.seen, { requests: 2, connections: 1 })
  assert.deepEqual(brief.seen, { requests: 2, connections: 2 })
})

test('a voice request that fails before any sound is made once more: busy, failing, or a dropped connection', async t => {
  const logged = voice(t)
  const fails: [string, Handler][] = [
    ['ElevenLabs 429 (system_busy): trying once more', res => void res.writeHead(429).end('{"detail":{"status":"system_busy"}}')],
    ['ElevenLabs 503: trying once more', res => void res.writeHead(503).end(`no, about "${TEXT}"`)],
    ['fetch failed: trying once more', res => void res.destroy()],
  ]
  for (const [log, fail] of fails) {
    const s = await serve(t, (res, n) => (n === 1 ? fail(res, n) : void res.end(AUDIO)))
    assert.deepEqual(await spoken(s.fetch), AUDIO, log)
    assert.equal(s.seen.requests, 2, log)
    assert.equal(logged.pop(), `[tts] ${log}`)
  }
  assert.deepEqual(logged, [])
})

test('it is made once more only, and the error is what came of the second', async t => {
  voice(t)
  const s = await serve(t, (res, n) => void res.writeHead(500 + n).end())
  await assert.rejects(spoken(s.fetch), /^Error: ElevenLabs 502$/)
  assert.equal(s.seen.requests, 2)
})

test('a request ElevenLabs refused for what it is, or that failed partway, is not made again', async t => {
  const logged = voice(t)
  const refused = await serve(t, res => void res.writeHead(401).end('{"detail":{"status":"quota_exceeded"}}'))
  await assert.rejects(spoken(refused.fetch), /ElevenLabs 401 \(quota_exceeded\)/)
  assert.equal(refused.seen.requests, 1)
  const partway = await serve(t, res => {
    res.write(AUDIO)
    setTimeout(() => res.destroy(), 30)
  })
  await assert.rejects(spoken(partway.fetch))
  assert.equal(partway.seen.requests, 1, 'the meeting has heard its start')
  assert.deepEqual(logged, [])
})

test('a kept connection that died unseen holds the voice up for a moment only: it is given up, and the next try gets a new one', async t => {
  const logged = voice(t)
  // The first request is answered, and the connection kept. The second gets nothing on it, as on a dead one.
  const s = await serve(t, (res, n) => void (n !== 2 && res.end(AUDIO)))
  await spoken(s.fetch)
  assert.equal(s.seen.connections, 1)
  assert.deepEqual(await spoken(s.fetch, undefined, 1000), AUDIO)
  assert.deepEqual(s.seen, { requests: 3, connections: 2 })
  assert.deepEqual(logged, ['[tts] ElevenLabs sent no audio in 1 s: trying once more'])
})

test('a slow voice that has begun is not given up, and a line that is stopped is not made again', async t => {
  voice(t)
  const slow = await serve(t, res => {
    res.write(AUDIO)
    setTimeout(() => res.end(AUDIO), 1500)
  })
  assert.equal((await spoken(slow.fetch, undefined, 1000)).length, AUDIO.length * 2)
  const s = await serve(t, () => {})
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  await assert.rejects(spoken(s.fetch, stop.signal))
  assert.equal(s.seen.requests, 1)
})

test("Claude's requests keep their connection too, and one that gets no reply is made again on a new one", async t => {
  const reply = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'In March.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  // The third request gets nothing.
  const s = await serve(t, (res, n) => void (n !== 3 && res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply)))
  const real = new Anthropic({ apiKey: 'test-key', fetch: s.fetch })
  const limits: unknown[] = []
  // The brain's own request, with its time limit made short enough to test.
  const client = {
    messages: {
      stream: (body: Anthropic.MessageStreamParams, options: Anthropic.RequestOptions) => {
        limits.push(options.timeout)
        return real.messages.stream(body, { ...options, timeout: 1000 })
      },
    },
  } as unknown as Pick<Anthropic, 'messages'>
  const brain = new Brain(client)
  const ask = async () => {
    const said: string[] = []
    for await (const event of brain.respond({ transcript: '', latest: 'Alex, when does it start?', brief: '', signal: new AbortController().signal })) {
      if (event.kind === 'say') said.push(event.text)
    }
    await sleep(20) // the connection is free again a moment after the reply ends; questions are seconds apart
    return said
  }
  assert.deepEqual(await ask(), ['In March.'])
  assert.deepEqual(await ask(), ['In March.'])
  assert.deepEqual(s.seen, { requests: 2, connections: 1 })
  assert.deepEqual(await ask(), ['In March.'], 'the third gets no reply, and is made again')
  assert.deepEqual(s.seen, { requests: 4, connections: 2 })
  assert.deepEqual(limits, [REPLY_STARTS_MS, REPLY_STARTS_MS, REPLY_STARTS_MS])
})
