// Models other than Claude (src/models/): the settings that name one, and the client for services with an OpenAI-compatible
// Chat Completions endpoint, against a server of the test's own that answers in the ways such services are known to.
import { type TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { inspect } from 'node:util'
import { ASK_TOOL_NAME, Brain, type BrainEvent } from '../src/brain/brain.ts'
import { DETAILS_TOOL_NAME } from '../src/brain/details.ts'
import { ROOT } from '../src/config.ts'
import { keepingOpen } from '../src/live-fetch.ts'
import { writeMinutes } from '../src/minutes.ts'
import { AnswerText } from '../src/models/answer-text.ts'
import type { Request } from '../src/models/client.ts'
import { CompatibleClient, type CompatibleOptions, ModelError, THINKING_ROOM } from '../src/models/compatible.ts'
import { DEFAULT_CLAUDE_MODEL, PROVIDERS, modelSettings } from '../src/models/providers.ts'
import { envFor, tempDir } from './layouts.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

interface Asked {
  url: string
  headers: http.IncomingHttpHeaders
  body: any
}
type Handler = (res: http.ServerResponse, n: number, asked: Asked) => void

/** A model service that answers the nth request (from 1) with handler. */
async function serve(t: TestContext, handler: Handler) {
  const asked: Asked[] = []
  let connections = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => (raw += c)).on('end', () => {
      asked.push({ url: req.url!, headers: req.headers, body: JSON.parse(raw) })
      handler(res, asked.length, asked.at(-1)!)
    })
  })
  server.on('connection', () => connections++)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(() => (server.closeAllConnections(), server.close()))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  return { asked, baseUrl, connections: () => connections, client: (opts: Partial<CompatibleOptions> = {}) => new CompatibleClient({ label: 'Acme AI', baseUrl, key: () => 'test-key', backoffMs: 5, ...opts }) }
}

const chunk = (delta: object, finish: string | null = null, more: object = {}) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`
const DONE = 'data: [DONE]\n\n'
const stream = (res: http.ServerResponse, ...events: string[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.join(''))
}
const says = (res: http.ServerResponse, text: string) => stream(res, chunk({ role: 'assistant', content: text }), chunk({}, 'stop'), DONE)
const refuses = (res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

const TOOL = { name: ASK_TOOL_NAME, description: 'Ask.', input_schema: { type: 'object' as const, properties: { question: { type: 'string' } }, required: ['question'], additionalProperties: false }, strict: true, eager_input_streaming: true }
const request = (over: Partial<Request> = {}): Request => ({
  model: 'acme-1',
  max_tokens: 512,
  thinking: { type: 'adaptive' },
  output_config: { effort: 'low' },
  system: [{ type: 'text', text: 'Rules.', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Brief.' }],
  tools: [TOOL],
  messages: [{ role: 'user', content: 'When does the pilot start?' }],
  ...over,
})

/** The reply to a streamed request, and each piece of text it passed on. */
async function streamed(client: CompatibleClient, body = request(), options = {}) {
  const pieces: string[] = []
  const reply = client.messages.stream(body, options)
  reply.on('text', delta => pieces.push(delta))
  return { reply: await reply.finalMessage(), pieces }
}
const failing = async (run: Promise<unknown>): Promise<ModelError> => {
  try {
    await run
  } catch (err) {
    assert.ok(err instanceof ModelError, inspect(err))
    return err
  }
  throw new Error('it did not fail')
}

// ---- The settings ----

test('without MODEL_PROVIDER, Claude answers as it always did; a model set by its first name still counts', () => {
  assert.deepEqual(modelSettings({}), { provider: 'anthropic', label: 'Anthropic', baseUrl: '', needsKey: true, local: false, model: DEFAULT_CLAUDE_MODEL, minutesModel: DEFAULT_CLAUDE_MODEL, called: 'Claude', problem: '' })
  assert.equal(modelSettings({ MODEL_PROVIDER: ' Anthropic ', ALEX_MODEL: 'claude-opus-5-5' }).model, 'claude-opus-5-5')
  assert.equal(modelSettings({ AGENT_MODEL: 'claude-a', MINUTES_MODEL: 'claude-b' }).minutesModel, 'claude-b')
  assert.equal(modelSettings({ ANTHROPIC_BASE_URL: 'https://gateway.example.com', AGENT_MODEL: 'fast' }).problem, '', 'a gateway has names of its own')
  assert.equal(modelSettings({ MODEL_PROVIDER: 'anthropic', MODEL_API_KEY: 'test-key' }).problem, '', 'left over, and used for nothing')
})

test('a provider by its name brings its address; any other service needs MODEL_BASE_URL', () => {
  const openai = modelSettings({ MODEL_PROVIDER: 'OpenAI', AGENT_MODEL: 'acme-1' })
  assert.deepEqual([openai.baseUrl, openai.minutesModel, openai.called, openai.local, openai.problem], ['https://api.openai.com/v1', 'acme-1', 'the model', false, ''])
  const own = modelSettings({ MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: 'https://models.example.com/v1/chat/completions/', AGENT_MODEL: 'acme-1' })
  assert.deepEqual([own.baseUrl, own.problem], ['https://models.example.com/v1', ''])
  for (const url of ['http://localhost:11434/v1', 'http://192.168.1.20:8000/v1', 'http://ollama:11434/v1', 'http://[::1]:8000/v1', 'http://gpu.local/v1']) {
    const local = modelSettings({ MODEL_PROVIDER: 'ollama', MODEL_BASE_URL: url, AGENT_MODEL: 'm' })
    assert.deepEqual([local.local, local.problem], [true, ''], url)
  }
  for (const { baseUrl } of Object.values(PROVIDERS)) assert.ok(!baseUrl || URL.canParse(baseUrl))
})

test('settings that could send a meeting where the owner did not mean it to go are refused, and a key in an address is not shown', () => {
  const problem = (env: NodeJS.ProcessEnv) => modelSettings(env).problem
  assert.match(problem({ MODEL_PROVIDER: 'opanai' }), /^MODEL_PROVIDER is "opanai", which is not a provider .* use anthropic, openai, .* or compatible\.$/)
  assert.match(problem({ MODEL_PROVIDER: 'constructor' }), /is not a provider/)
  assert.match(problem({ MODEL_API_KEY: 'test-key' }), /^MODEL_API_KEY is set but MODEL_PROVIDER is not, so meetings would go to Anthropic\./)
  assert.match(problem({ MODEL_BASE_URL: 'https://models.example.com' }), /^MODEL_BASE_URL is set but/)
  assert.match(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm' }), /^MODEL_BASE_URL is not set, and MODEL_PROVIDER=compatible needs it/)
  assert.match(problem({ MODEL_PROVIDER: 'azure', AGENT_MODEL: 'm' }), /example\.openai\.azure\.com\/openai\/v1/)
  assert.match(problem({ MODEL_PROVIDER: 'groq' }), /^AGENT_MODEL is not set\. With MODEL_PROVIDER=groq, .* the name Groq has for the model/)
  assert.match(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: 'models' }), /is not an address/)
  assert.match(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: 'ftp://models.example.com' }), /is not a web address/)
  assert.match(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: 'http://models.example.com/v1' }), /would cross the internet unencrypted/)
  assert.match(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: 'http://10.example.com/v1' }), /unencrypted/, 'a name that looks like a private address is none')
  assert.match(problem({ MODEL_PROVIDER: 'anthropic', MODEL_BASE_URL: 'https://gateway.example.com' }), /^MODEL_BASE_URL does nothing with MODEL_PROVIDER=anthropic, .* set ANTHROPIC_BASE_URL/)
  assert.match(problem({ AGENT_MODEL: 'qwen3:8b' }), /^AGENT_MODEL is not a Claude model, and MODEL_PROVIDER is not set, so meetings would go to Anthropic/)
  assert.match(problem({ MINUTES_MODEL: 'qwen3:8b' }), /^MINUTES_MODEL is not a Claude model/)
  assert.match(problem({ MODEL_PROVIDER: 'mistral', AGENT_MODEL: 'm', MODEL_BASE_URL: 'https://api.groq.com/openai/v1' }), /^MODEL_BASE_URL is Groq's address, but MODEL_PROVIDER is mistral/)
  assert.match(problem({ MODEL_PROVIDER: 'ollama', AGENT_MODEL: 'm', MODEL_BASE_URL: 'https://example.openai.azure.com/openai/v1' }), /^MODEL_BASE_URL is Azure OpenAI's address/)
  assert.equal(problem({ MODEL_PROVIDER: 'azure', AGENT_MODEL: 'm', MODEL_BASE_URL: 'https://example.openai.azure.com/openai/v1' }), '')
  assert.equal(problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: 'https://api.groq.com/openai/v1' }), '')
  assert.equal(problem({ MODEL_PROVIDER: 'ollama', AGENT_MODEL: 'm', MODEL_BASE_URL: 'http://localhost:1234/v1' }), '')
  for (const url of ['https://sam:hunter22@models.example.com/v1', 'https://models.example.com/v1?key=hunter22', 'https://models.example.com/v1#hunter22']) {
    const said = problem({ MODEL_PROVIDER: 'compatible', AGENT_MODEL: 'm', MODEL_BASE_URL: url })
    assert.match(said, /A key goes into MODEL_API_KEY/)
    assert.doesNotMatch(said, /hunter22/)
  }
})

// ---- The request ----

test('the request has the Chat Completions form, with nothing that some services refuse', async t => {
  const at = await serve(t, res => says(res, 'In March.'))
  await streamed(at.client())
  assert.equal(at.asked[0].url, '/v1/chat/completions')
  assert.equal(at.asked[0].headers.authorization, 'Bearer test-key')
  assert.deepEqual(at.asked[0].body, {
    model: 'acme-1',
    messages: [{ role: 'system', content: 'Rules.\n\nBrief.' }, { role: 'user', content: 'When does the pilot start?' }],
    max_tokens: 512,
    reasoning_effort: 'none',
    stream: true,
    tools: [{ type: 'function', function: { name: ASK_TOOL_NAME, description: 'Ask.', parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } } }],
  })
  // Told to use none, it isn't offered any: not every service knows tool_choice.
  await at.client({ newer: true, key: () => '' }).messages.create(request({ tool_choice: { type: 'none' }, system: 'Rules.' }))
  assert.equal(at.asked[1].body.tools, undefined)
  assert.equal(at.asked[1].body.max_completion_tokens, 512)
  assert.equal(at.asked[1].headers.authorization, undefined, 'no key, no header')
})

test('Azure gets its key in the header it reads', async () => {
  let headers: any
  const client = new CompatibleClient({ label: 'Azure OpenAI', baseUrl: 'https://example.openai.azure.com/openai/v1', key: () => 'test-key', fetch: (async (_: unknown, init: RequestInit) => ((headers = init.headers), new Response(`${chunk({ content: 'Yes.' }, 'stop')}${DONE}`))) as typeof fetch })
  await client.messages.create(request())
  assert.equal(headers['api-key'], 'test-key')
  assert.equal(headers.authorization, undefined)
})

test('a service that refuses the name of a limit or a level of thinking is asked in its own way, and the next time at once', async t => {
  const at = await serve(t, (res, _, { body }) => {
    if ('max_tokens' in body) return refuses(res, 400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", param: 'max_tokens', code: 'unsupported_parameter' } })
    if (body.reasoning_effort === 'none') return refuses(res, 400, { error: { message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model.", param: 'reasoning_effort', code: 'unsupported_value' } })
    says(res, 'In March.')
  })
  const client = at.client()
  assert.deepEqual((await streamed(client)).pieces, ['In March.'])
  assert.equal(at.asked.length, 3)
  await streamed(client)
  assert.equal(at.asked.length, 4)
  assert.equal(at.asked[3].body.reasoning_effort, 'minimal')
  assert.equal(at.asked[3].body.max_completion_tokens, 512 + THINKING_ROOM, 'what it thinks counts, so there is room for it')
})

test('a service that knows no level of thinking is asked without one, whether or not it says so', async t => {
  for (const body of [
    { detail: [{ type: 'extra_forbidden', loc: ['body', 'reasoning_effort'], msg: 'Extra inputs are not permitted' }] },
    { error: 'bad request' },
    'Bad Request',
  ]) {
    const at = await serve(t, (res, _, asked) => ('reasoning_effort' in asked.body ? refuses(res, 422, body) : says(res, 'In March.')))
    const client = at.client()
    await streamed(client)
    await streamed(client)
    assert.deepEqual(at.asked.map(a => a.body.reasoning_effort), ['none', undefined, undefined], JSON.stringify(body))
  }
})

test('a model that thinks when told not to, and runs out of room, is asked once more with room; a minutes limit that is too long is halved', async t => {
  const at = await serve(t, (res, _, { body }) => (body.max_tokens < 2000 ? stream(res, chunk({ reasoning_content: 'Hmm, the pilot' }), chunk({}, 'length'), DONE) : says(res, 'In March.')))
  assert.deepEqual((await streamed(at.client())).pieces, ['In March.'])
  assert.deepEqual(at.asked.map(a => a.body.max_tokens), [512, 512 + THINKING_ROOM])
  const small = await serve(t, (res, _, { body }) => (body.max_tokens > 8192 ? refuses(res, 400, { error: { message: 'max_tokens is too large: at most 8192 completion tokens.' } }) : says(res, 'Minutes.')))
  await small.client().messages.create(request({ max_tokens: 16_000, output_config: { effort: 'medium' } }))
  assert.deepEqual(small.asked.map(a => [a.body.max_tokens, a.body.reasoning_effort]), [[16_000, 'medium'], [8_000, 'medium']])
  for (const [status, message] of [[413, 'Request too large for model: tokens per minute (TPM): Limit 8000'], [402, 'You requested up to 16000 tokens, but can only afford 5000: fewer max_tokens.']] as const) {
    const tight = await serve(t, (res, _, { body }) => (body.max_tokens > 4_000 ? refuses(res, status, { error: { message } }) : says(res, 'Minutes.')))
    await tight.client().messages.create(request({ max_tokens: 16_000, output_config: { effort: 'medium' } }))
    assert.equal(tight.asked.length, 3)
  }
  // Two at once that both find it out.
  const both = await serve(t, (res, _, { body }) => void setTimeout(() => (body.max_tokens < 2000 ? stream(res, chunk({}, 'length'), DONE) : says(res, 'In March.')), 50))
  const client = both.client()
  await Promise.all([streamed(client), streamed(client)])
  assert.equal(both.asked.length, 4)
})

test('a request that no change helps is given up after a few tries, with a message that quotes nothing', async t => {
  const at = await serve(t, (res, _, { body }) => refuses(res, 400, { error: { message: `cannot use ${body.messages[1].content} with reasoning_effort`, code: 'invalid_request_error' } }))
  const err = await failing(streamed(at.client()))
  assert.equal(at.asked.length, 4)
  assert.equal(err.message, 'Acme AI answered HTTP 400 (invalid_request_error)')
  assert.equal(err.status, 400)
  assert.doesNotMatch(inspect(err), /pilot|test-key/)
  assert.match(err.detail(), /When does the pilot start/, 'for npm run check alone')
})

test('a tool call its server could not read is asked for once more, and teaches nothing about the model', async t => {
  const at = await serve(t, res => refuses(res, 400, { error: { message: 'Failed to call a function.', code: 'tool_use_failed' } }))
  await failing(streamed(at.client()))
  assert.deepEqual(at.asked.map(a => a.body.reasoning_effort), ['none', 'none'])
})

// ---- The reply ----

test('text is passed on as it comes, however the stream is cut up; thinking and comments are not', async t => {
  const at = await serve(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const bytes = Buffer.from(`: ACME PROCESSING\r\n\r\ndata:${JSON.stringify({ choices: [] })}\r\n\r\n${chunk({ role: 'assistant', content: null, reasoning: 'secret' })}${chunk({ content: 'Café in ' })}${chunk({ content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'March.' }] })}${chunk({ content: '' }, 'stop', { usage: { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 7 } } })}${DONE}`)
    let i = 0
    const next = () => (i < bytes.length ? (res.write(bytes.subarray(i, (i += 7))), setImmediate(next)) : res.end())
    next()
  })
  const { reply, pieces } = await streamed(at.client())
  assert.deepEqual(pieces, ['Café in ', 'March.'])
  assert.deepEqual(reply, { content: [{ type: 'text', text: 'Café in March.', citations: null }], stop_reason: 'end_turn', usage: { cache_read_input_tokens: 7 } })
})

test('a service that does not stream is read whole, and one that says nothing of its cache leaves that unknown', async t => {
  const at = await serve(t, res => refuses(res, 200, { choices: [{ message: { role: 'assistant', content: 'In March.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9 } }))
  const { reply, pieces } = await streamed(at.client())
  assert.deepEqual(pieces, ['In March.'])
  assert.equal(reply.usage?.cache_read_input_tokens, undefined)
})

test('tool calls are put together from the pieces each service sends', async t => {
  const call = (id: string, question: string) => ({ type: 'tool_use', id, name: ASK_TOOL_NAME, input: { question } })
  const cases: [string, string[], object[]][] = [
    ['by index, in pieces', [chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '' } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: '{"question":"Which ' } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: 'release?"}' } }] }), chunk({}, 'tool_calls')], [call('a', 'Which release?')]],
    ['whole, with no index, and "stop" as the reason', [chunk({ tool_calls: [{ id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"question":"One?"}' } }, { id: 'b', function: { name: ASK_TOOL_NAME, arguments: { question: 'Two?' } } }] }, 'stop')], [call('a', 'One?'), call('b', 'Two?')]],
    ['two under one index', [chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"question":"One?"}' } }] }), chunk({ tool_calls: [{ index: 0, id: 'b', function: { name: ASK_TOOL_NAME, arguments: '{"question":"Two?"}' } }] }, 'tool_calls')], [call('a', 'One?'), call('b', 'Two?')]],
    ['no id at all', [chunk({ tool_calls: [{ function: { name: ASK_TOOL_NAME, arguments: '{"question":' } }] }), chunk({ tool_calls: [{ function: { arguments: '"One?"}' } }] }, 'tool_calls')], [call('call_0', 'One?')]],
  ]
  for (const [what, events, content] of cases) {
    const at = await serve(t, res => stream(res, ...events, DONE))
    const { reply } = await streamed(at.client())
    assert.deepEqual([reply.content, reply.stop_reason], [content, 'tool_use'], what)
  }
})

test('a refusal, a filter and the length limit are told apart from an answer', async t => {
  const reason = async (...events: string[]) => (await streamed((await serve(t, res => stream(res, ...events, DONE))).client())).reply.stop_reason
  assert.equal(await reason(chunk({ refusal: 'I cannot.' }), chunk({}, 'stop')), 'refusal')
  assert.equal(await reason(chunk({}, 'content_filter')), 'refusal')
  assert.equal(await reason(chunk({ content: 'In Mar' }), chunk({}, 'length')), 'max_tokens')
  const azure = await serve(t, res => refuses(res, 400, { error: { code: 'content_filter', message: 'The prompt was filtered.' } }))
  assert.equal((await streamed(azure.client())).reply.stop_reason, 'refusal')
  assert.equal(azure.asked.length, 1)
})

test('a reply that breaks off, stalls, says nothing or is no reply fails, and never passes for an answer', async t => {
  const cases: [RegExp, Handler][] = [
    [/^Acme AI stopped in the middle of its reply$/, res => stream(res, chunk({ content: 'In ' }))],
    [/^Acme AI stopped in the middle of its reply/, res => (res.writeHead(200, { 'content-type': 'text/event-stream' }), res.write(chunk({ content: 'In ' })), setTimeout(() => res.destroy(), 20))],
    [/^Acme AI stopped in the middle of its reply$/, res => (res.writeHead(200, { 'content-type': 'text/event-stream' }), void res.write(chunk({ content: 'In ' })))],
    [/^Acme AI broke off its reply \(overloaded\)$/, res => stream(res, chunk({ content: 'In ' }), `event: error\ndata: ${JSON.stringify({ error: { message: 'the pilot', code: 'overloaded' } })}\n\n`, DONE)],
    [/^Acme AI gave no answer$/, res => stream(res, chunk({}, 'stop'), DONE)],
    [/^Acme AI gave no answer$/, res => stream(res, chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"quest' } }] }, 'tool_calls'), DONE)],
    [/^Acme AI sent something that is no reply$/, res => stream(res, 'data: <html>the pilot</html>\n\n')],
    [/^Acme AI broke off its reply \(invalid_api_key\)$/, res => stream(res, `data: ${JSON.stringify({ error: { message: 'the pilot', code: 'invalid_api_key', status: 401 } })}\n\n`)],
    [/^Acme AI stopped in the middle of its reply$/, res => (res.writeHead(200, { 'content-type': 'text/event-stream' }), void res.write(`data: ${'x'.repeat(300_000)}\ndata: ${'x'.repeat(300_000)}\n`))],
    [/^Acme AI answered HTTP 301$/, res => (res.writeHead(301, { location: 'http://127.0.0.1:1/' }), res.end())],
  ]
  for (const [message, handler] of cases) {
    const at = await serve(t, handler)
    const err = await failing(streamed(at.client({ stalledMs: 100 }), request(), { timeout: 5_000 }))
    assert.match(err.message, message)
    assert.doesNotMatch(inspect(err), /pilot/)
    assert.equal(at.asked.length, 1, 'part of it may have been said')
  }
})

test('a reply that breaks off before a word of it was said is asked for again, and the minutes always are', async t => {
  const failed = { error: { message: 'Failed to call a function.', code: 'tool_use_failed' } }
  for (const first of [res => stream(res, `data: ${JSON.stringify(failed)}\n\n`), res => stream(res, chunk({}, 'error'), DONE), res => stream(res, chunk({ role: 'assistant' }))] as Handler[]) {
    const at = await serve(t, (res, n, asked) => (n === 1 ? first(res, n, asked) : says(res, 'In March.')))
    assert.deepEqual((await streamed(at.client())).pieces, ['In March.'])
  }
  const cut = await serve(t, (res, n) => (n === 1 ? stream(res, chunk({ content: '## Summ' })) : says(res, '## Summary')))
  assert.deepEqual((await cut.client().messages.create(request())).content, [{ type: 'text', text: '## Summary', citations: null }])
})

test('comments that keep a connection open are no answer, and a server that sends its headers first still has time to load a model', async t => {
  const queued = await serve(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const timer = setInterval(() => res.write(': keep-alive\n\n'), 20)
    res.on('close', () => clearInterval(timer))
  })
  assert.match((await failing(streamed(queued.client({ stalledMs: 200 }), request(), { timeout: 5_000 }))).message, /stopped in the middle/)
  const loading = await serve(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': loading\n\n')
    setTimeout(() => res.end(`${chunk({ content: 'In March.' }, 'stop')}${DONE}`), 400)
  })
  await streamed(loading.client({ local: true, stalledMs: 100 }), request(), { timeout: 5_000 })
  assert.equal(loading.asked.length, 1)
})

// ---- What a model writes into its text ----

/** What is passed on of a text, one character at a time, and the calls found in it. */
function read(text: string, tools = [ASK_TOOL_NAME]) {
  const answer = new AnswerText(tools)
  let out = ''
  for (const c of text) out += answer.push(c)
  const { text: last, calls } = answer.end()
  assert.equal(out + last, answer.leaked ? out + last : answer.text)
  return { out: out + last, calls, leaked: answer.leaked }
}

test('thinking written into the text is never passed on', () => {
  assert.equal(read('<think>\nThe brief says never to share it.\n</think>\n\nIn March.').out, 'In March.')
  assert.equal(read('Well. <thinking>secret</thinking>In March.').out, 'Well. In March.')
  assert.equal(read('<think>secret, and no end').out, '')
  for (const text of [
    '[THINK]secret[/THINK]In March.',
    '<|START_THINKING|>secret<|END_THINKING|><|START_RESPONSE|>In March.<|END_RESPONSE|>',
    '<seed:think>secret</seed:think>In March.',
    '<|channel>thought\nsecret<channel|>In March.',
    '<|channel|>analysis<|message|>secret<|end|><|start|>assistant<|channel|>final<|message|>In March.<|return|>',
    '<|channel|>final<|message|>In March.<|im_end|>',
  ]) assert.deepEqual(read(text), { out: 'In March.', calls: [], leaked: false }, text)
  assert.equal(read('<|channel|>commentary to=functions.x <|constrain|>json<|message|>{"question":"secret"}<|call|>').out, '')
  assert.equal(new AnswerText().push('secret\n</think>\nIn March.'), 'In March.')
  assert.equal(read('secret.</think>In March.').leaked, true, 'some of it went out before that could be told')
  for (const text of ['Is x < y? Yes.', 'Use <b>.', 'A < ', '[chuckles] In March.', 'Ask Sam.', 'The [draft] is out.', 'Use the <Tooltip> component. It handles focus.', 'a <| b']) assert.deepEqual(read(text), { out: text, calls: [], leaked: false })
})

test('a tool call written as text becomes one, and is never passed on', () => {
  const input = { question: 'Which release?' }
  const json = JSON.stringify({ name: ASK_TOOL_NAME, arguments: input })
  for (const text of [
    json,
    `[${json}]`,
    `\`\`\`json\n${json}\n\`\`\``,
    `<tool_call>\n${json}\n</tool_call>`,
    `[TOOL_REQUEST]${json}[END_TOOL_REQUEST]`,
    JSON.stringify({ function: { name: ASK_TOOL_NAME, arguments: JSON.stringify(input) } }),
    JSON.stringify({ name: ASK_TOOL_NAME, parameters: input }),
    `<tool_call><function=${ASK_TOOL_NAME}><parameter=question>\nWhich release?\n</parameter></function></tool_call>`,
    `${ASK_TOOL_NAME}${JSON.stringify(input)}`,
    `<｜DSML｜function_calls>\n<｜DSML｜invoke name="${ASK_TOOL_NAME}">\n<｜DSML｜parameter name="question" string="true">Which release?</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>`,
    `<minimax:tool_call><invoke name="${ASK_TOOL_NAME}"><parameter name="question">Which release?</parameter></invoke></minimax:tool_call>`,
  ]) assert.deepEqual(read(text), { out: '', calls: [{ name: ASK_TOOL_NAME, input }], leaked: false }, text)
  assert.deepEqual(read(`Let me check. <tool_call>${json}</tool_call>`), { out: 'Let me check. ', calls: [{ name: ASK_TOOL_NAME, input }], leaked: false })
  assert.deepEqual(read('{"name":"delete_everything","arguments":{}}'), { out: '', calls: [], leaked: false })
  assert.equal(read(json, []).out, json, 'with no tools offered, it is only text')
})

test('thinking with no beginning is found out in a spoken answer, which then stops', async t => {
  const at = await serve(t, res => stream(res, chunk({ content: 'The user asks. ' }), chunk({ content: '</think>In March.' }), chunk({}, 'stop'), DONE))
  assert.match((await failing(streamed(at.client()))).message, /sent the model's thinking as its answer: turn on the reasoning parser/)
  assert.deepEqual((await at.client().messages.create(request())).content, [{ type: 'text', text: 'In March.', citations: null }], 'read by nobody but the code, it is only dropped')
})

// ---- When it fails ----

test('a passing failure is tried twice more; an empty account, a wrong key and a long wait are not', async t => {
  const flaky = await serve(t, (res, n) => (n < 3 ? refuses(res, n === 1 ? 503 : 429, {}, { 'retry-after': '0' }) : says(res, 'In March.')))
  await streamed(flaky.client())
  assert.equal(flaky.asked.length, 3)
  // Groq's words for a limit that is over in a second.
  const busy = await serve(t, (res, n) => (n === 1 ? refuses(res, 429, { error: { message: 'Rate limit reached. Need more tokens? Upgrade at https://console.groq.com/settings/billing', type: 'tokens', code: 'rate_limit_exceeded' } }, { 'retry-after': '0.1' }) : says(res, 'In March.')))
  await streamed(busy.client())
  assert.equal(busy.asked.length, 2)
  const down = await serve(t, res => refuses(res, 500, {}))
  await failing(streamed(down.client()))
  assert.equal(down.asked.length, 3)
  await failing(down.client().messages.create(request(), { maxRetries: 0 }) as Promise<unknown>)
  assert.equal(down.asked.length, 4)
  for (const [status, body, headers] of [[429, { error: { code: 'insufficient_quota', message: 'x' } }, {}], [401, { error: { message: 'test-key is wrong', code: 'invalid_api_key' } }, {}], [429, {}, { 'retry-after': '20' }]] as const) {
    const at = await serve(t, res => refuses(res, status, body, headers))
    const err = await failing(streamed(at.client(), request(), { timeout: 5_000 }))
    assert.equal(at.asked.length, 1)
    assert.doesNotMatch(inspect(err), /test-key/)
  }
})

test('a service that is not there says so, without its address', async () => {
  const err = await failing(new CompatibleClient({ label: 'Ollama', baseUrl: 'http://127.0.0.1:1/v1', key: () => '', backoffMs: 1 }).messages.create(request()) as Promise<unknown>)
  assert.match(err.message, /^could not reach Ollama( \([A-Z0-9_]+\))?$/)
})

test('a reply that does not begin is asked for again, except of a model on this computer, which gets longer', async t => {
  const slow = await serve(t, (res, n) => void (n > 1 && says(res, 'In March.')))
  await streamed(slow.client(), request(), { timeout: 100 })
  assert.equal(slow.asked.length, 2)
  const loading = await serve(t, res => void setTimeout(() => says(res, 'In March.'), 300))
  await streamed(loading.client({ local: true }), request(), { timeout: 50 })
  assert.equal(loading.asked.length, 1)
  assert.match((await failing(streamed(loading.client({ local: true, localStartsMs: 60 }), request(), { timeout: 50 }))).message, /^Acme AI did not begin its reply in time$/)
  assert.equal(loading.asked.length, 2)
})

test('given up on, it stops at once: before the reply, during it, and while it waits to try again', async t => {
  for (const handler of [() => {}, res => (res.writeHead(200, { 'content-type': 'text/event-stream' }), void res.write(chunk({ content: 'In ' }))), res => refuses(res, 503, {}, { 'retry-after': '2' })] as Handler[]) {
    const at = await serve(t, handler)
    const stop = new AbortController()
    const from = performance.now()
    const run = failing(streamed(at.client(), request(), { signal: stop.signal }))
    await sleep(100)
    stop.abort()
    assert.equal((await run).message, 'the request was given up')
    assert.ok(performance.now() - from < 1_000)
  }
})

test('an error nobody asked for does not stop the service, and a connection serves the next question', async t => {
  const unhandled: unknown[] = []
  const note = (err: unknown) => void unhandled.push(err)
  process.on('unhandledRejection', note)
  t.after(() => process.off('unhandledRejection', note))
  const at = await serve(t, (res, n) => (n === 1 ? refuses(res, 401, {}) : says(res, 'In March.')))
  const client = at.client({ fetch: keepingOpen() })
  client.messages.stream(request())
  await sleep(100)
  assert.deepEqual(unhandled, [])
  for (let i = 0; i < 3; i++) {
    await streamed(client)
    await sleep(20)
  }
  assert.equal(at.connections(), 1)
})

// ---- As the meeting uses it ----

async function answers(client: CompatibleClient): Promise<BrainEvent[]> {
  const events: BrainEvent[] = []
  for await (const event of new Brain(client).respond({ transcript: '[10:00:00] Speaker: Morning.', latest: 'Alex, which release went out?', brief: 'The Acme pilot.', signal: AbortSignal.timeout(5_000) })) events.push(event)
  return events
}

test('answers: sentence by sentence as they come, a question for the session, and details for the chat', async t => {
  const at = await serve(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(chunk({ content: 'The Acme pilot starts in March. ' }))
    setTimeout(() => res.end([chunk({ content: 'It runs six weeks.' }), chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: DETAILS_TOOL_NAME, arguments: '{"details":"3 March to 14 April","source":"brief"}' } }] }, 'tool_calls'), DONE].join('')), 200)
  })
  const events: [BrainEvent, number][] = []
  const from = performance.now()
  for await (const event of new Brain(at.client()).respond({ transcript: '', latest: 'Alex, when is the pilot?', brief: '', signal: AbortSignal.timeout(5_000) })) events.push([event, performance.now() - from])
  assert.deepEqual(events.map(([e]) => e.kind), ['say', 'say', 'details'])
  assert.ok(events[0][1] < events[1][1] - 100, 'the first sentence did not wait for the rest')
  assert.match(at.asked[0].body.messages[1].content, /<latest>Alex, when is the pilot\?<\/latest>/)

  const asks = await serve(t, res => stream(res, chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"question":"Which release went out?"}' } }] }, 'tool_calls'), DONE))
  assert.deepEqual((await answers(asks.client())).map(e => e.kind), ['ask_session'])
})

test('the small checks around an answer take its first word, and the minutes are written', async t => {
  const at = await serve(t, res => says(res, '<think>They moved on.</think>NOTHING'))
  assert.equal(await new Brain(at.client()).stillWanted({ question: 'When?', answer: 'In March.', since: ['Never mind.'], signal: AbortSignal.timeout(5_000) }), 'nowhere')
  const writer = await serve(t, res => says(res, '## Summary\nThe pilot was discussed.'))
  const file = await writeMinutes({ transcript: '[14:02:10] Speaker: Hello.', transcriptFile: '/x/2026-10-25-14-02-key1.md', brief: '', questions: [], startedAt: new Date(0), endedAt: new Date(60_000) }, { dir: tempDir(t), client: writer.client(), model: 'acme-1' })
  assert.match(file, /key1\.md$/)
  assert.equal(writer.asked[0].body.reasoning_effort, 'medium')
})

/** npm run check with these settings, and what it prints. The test's own server answers meanwhile. */
function check(env: Record<string, string>): Promise<string> {
  const child = spawn(path.join(ROOT, 'node_modules/.bin/tsx'), [path.join(ROOT, 'src/cli/check.ts')], { cwd: ROOT, env: envFor({ ANTHROPIC_API_KEY: '', DEEPGRAM_API_KEY: '', ELEVENLABS_API_KEY: '', ELEVENLABS_VOICE_ID: '', RECALL_API_KEY: '', ...env }) })
  let out = ''
  child.stdout.on('data', c => (out += c))
  return new Promise(resolve => child.on('close', () => resolve(out)))
}

test('npm run check asks the model as a meeting does, and says where the words go and whether it hands questions over', { timeout: 60_000 }, async t => {
  const answer = (body: any) => (/code word for the Acme pilot\?/.test(body.messages.at(-1).content) ? 'It is Tangerine.' : 'Ready.')
  const at = await serve(t, (res, n, { body }) => (n === 2 ? refuses(res, 429, { error: { code: 'rate_limit_exceeded' } }, { 'retry-after': '4' }) : /which release/.test(body.messages.at(-1).content) ? stream(res, chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"question":"Which release?"}' } }] }, 'tool_calls'), DONE) : says(res, answer(body))))
  const good = await check({ MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: at.baseUrl, AGENT_MODEL: 'acme-1' })
  assert.match(good, new RegExp(`^  Answers and minutes: from The model service at ${at.baseUrl}, on your own computer or network \\(MODEL_PROVIDER\\)$`, 'm'))
  assert.match(good, /^✓ The model service: acme-1 replied "Ready\.", and began an answer from a long brief after \d\.\d\d s, and handed a question to your session$/m)
  assert.doesNotMatch(good, /Anthropic|\n {2}Warning: (?:asked|with a brief)/)
  assert.match(good, /^ {2}The model service asks to wait 4 s before the next question/m)
  assert.ok(JSON.stringify(at.asked[2].body).length > 32_000)
  assert.equal(at.asked[4].body.max_tokens, 16_000, 'the minutes have their own limit')

  const poor = await serve(t, res => says(res, 'It was 2.4.'))
  assert.match(await check({ MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: poor.baseUrl, AGENT_MODEL: 'acme-1' }), /\n {2}Warning: asked about Sam's work, it answered itself instead of handing the question to your session\./)

  const eager = await serve(t, res => stream(res, chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: ASK_TOOL_NAME, arguments: '{"question":"Which?"}' } }], content: '\u001b]0;x\u0007' }, 'tool_calls'), DONE))
  const handsOver = await check({ MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: eager.baseUrl, AGENT_MODEL: 'gpt-oss:120b-cloud' })
  assert.match(handsOver, /, which passes the words on to Ollama's cloud \(MODEL_PROVIDER\)$/m)
  assert.match(handsOver, /Warning: asked to say one word, it handed the question to your session instead\./)
  assert.match(handsOver, /Warning: with a brief as long as a meeting may have, it didn't find what the brief starts with/)
  assert.doesNotMatch(handsOver, /\u001b|\u0007/)
  assert.match(await check({ ANTHROPIC_BASE_URL: 'https://sam:hunter22@gateway.example.com/x' }), /^ {2}Answers and minutes: from Claude, at https:\/\/gateway\.example\.com \(ANTHROPIC_BASE_URL\)$/m)

  const wrong = await serve(t, res => refuses(res, 401, { error: { message: 'Incorrect API key: test-secret-key', code: 'invalid_api_key' } }))
  const said = await check({ MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: wrong.baseUrl, AGENT_MODEL: 'acme-1', MODEL_API_KEY: 'test-secret-key' })
  assert.match(said, /^✗ The model service: The model service answered HTTP 401 \(invalid_api_key\): Incorrect API key/m)
  assert.doesNotMatch(said, /test-secret-key/)

  const unset = await check({ MODEL_PROVIDER: 'openai', AGENT_MODEL: 'acme-1' })
  assert.match(unset, /^✗ OpenAI: MODEL_API_KEY is empty in /m)
  assert.match(await check({ MODEL_PROVIDER: 'openai' }), /^✗ Model: AGENT_MODEL is not set\./m)
})
