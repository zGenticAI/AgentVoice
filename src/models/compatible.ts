// The client for any provider with an OpenAI-compatible Chat Completions endpoint: OpenAI, Azure OpenAI, Gemini, Groq,
// Mistral, OpenRouter and others, and the servers for a model on your own computer (Ollama, LM Studio, vLLM, llama.cpp).
// It takes the request as the meeting code writes it for Claude (src/models/client.ts), sends its Chat Completions form,
// and gives back a reply of Claude's shape.
//
// "Compatible" services differ, so it sends as little as will do (no temperature, no strict schemas, no tool_choice), and
// where one refuses the name of the token limit or a level of thinking, it tries the next and keeps to what worked.
// Whatever is asked for, the reply is streamed: that way there is one kind of reply to read, and a slow one shows life.
//
// No error here holds a word of the request or the reply, since errors go to the log and to the owner's session, and a
// provider's own message can quote the meeting. npm run check, which sends nothing of a meeting, may ask for it (detail).
import type Anthropic from '@anthropic-ai/sdk'
import { AnswerText, type ToolCall, isObject, toolInput } from './answer-text.ts'
import type { ModelClient, Reply, ReplyStream, Request, RequestOptions } from './client.ts'

/** A reply that has begun may pause this long (ms) before it counts as lost: only where someone waits for it (RequestOptions.timeout). */
export const STALLED_MS = 30_000
/** A model on the owner's own computer may take this long to begin (ms): it is loaded when it is first asked. */
export const LOCAL_STARTS_MS = 60_000
/** The longest a provider's Retry-After is waited for (ms): with someone waiting for the answer, and without. */
const RETRY_AFTER_MS = { spoken: 3_000, unhurried: 90_000 }
/** Added to a short limit for a model that thinks, since most providers count its thinking in the limit. */
export const THINKING_ROOM = 2_000
/** A limit this long has room for thinking as it is. */
const ROOMY = 4_000
/** What a reply may hold in all (characters), whatever the provider makes of the token limit. */
const MAX_REPLY = 400_000

/** A failed request. Its message can go anywhere; what the provider said only comes from detail(). */
export class ModelError extends Error {
  /** The HTTP status, if there was one. */
  readonly status?: number
  /** How long the provider asked to be left alone (ms), if it did. */
  readonly retryAfterMs?: number
  // Private, so that printing the error doesn't print it.
  readonly #detail: string
  constructor(message: string, opts: { status?: number; detail?: string; retryAfterMs?: number | null } = {}) {
    super(message)
    if (opts.status !== undefined) this.status = opts.status
    if (typeof opts.retryAfterMs === 'number') this.retryAfterMs = opts.retryAfterMs
    this.#detail = opts.detail ?? ''
  }
  /** The provider's own words, which can quote the request: for a request that holds nothing of a meeting. */
  detail(): string {
    return this.#detail
  }
}

/** How much to think, least first. null: say nothing of it, and the model does as it always does. */
type Effort = 'none' | 'minimal' | 'low' | 'medium' | null
const EFFORTS: Record<'quick' | 'thorough', readonly Effort[]> = {
  // Someone waits for these: as little as the model takes.
  quick: ['none', 'minimal', 'low', null],
  // The minutes.
  thorough: ['medium', null],
}

export interface CompatibleOptions {
  label: string
  baseUrl: string
  /** The key, or '' for none. Asked for with each request. */
  key: () => string
  /** The model runs on this computer or its private network. */
  local?: boolean
  /** Starts with max_completion_tokens, the token limit's newer name, which OpenAI's own models want. */
  newer?: boolean
  fetch?: typeof fetch
  /** Tests shorten these. */
  stalledMs?: number
  localStartsMs?: number
  backoffMs?: number
}

/** What a provider said when it refused a request. */
interface Refusal {
  status: number
  /** Its message, for the rules below and for detail() only. */
  text: string
  /** Its short code, for the log: only where it looks like one. */
  code: string
  retryAfterMs: number | null
}

/** A refusal of a parameter itself, not of its value. */
const UNKNOWN = /unrecogni[sz]ed|unsupported parameter|unknown (?:parameter|field|argument|name)|does not support parameter|is not supported with this model|extra inputs|not permitted|unexpected/i

/** A refusal of the token limit itself. */
const LIMIT = /max_(?:completion_|new_)?tokens|context (?:length|window)|too many tokens|too large|too long/i

export class CompatibleClient implements ModelClient {
  readonly messages: ModelClient['messages']
  private limitField: 'max_tokens' | 'max_completion_tokens'
  private renamed = false
  /** Asked not to think, the model thought all the same, and ran out of room for its answer. */
  private thinksAnyway = false
  /** The place in EFFORTS that works, for each kind of request. */
  private readonly effort = { quick: 0, thorough: 0 }

  constructor(private readonly opts: CompatibleOptions) {
    this.limitField = opts.newer ? 'max_completion_tokens' : 'max_tokens'
    this.messages = {
      create: (body, options) => this.reply(body, options ?? {}, () => {}),
      stream: (body, options) => this.stream(body, options ?? {}),
    }
  }

  private stream(body: Request, options: RequestOptions): ReplyStream {
    const listeners: ((delta: string) => void)[] = []
    // A tick later, so that whoever asked can listen first.
    const reply = Promise.resolve().then(() => this.reply(body, options, delta => listeners.forEach(listen => listen(delta)), true))
    // Its error is for whoever asks for the message: one nobody asked for must not stop the service.
    reply.catch(() => {})
    return { on: (_event, listener) => listeners.push(listener), finalMessage: () => reply }
  }

  /** Asks until there is a reply, or a reason to stop. spoken: each piece of it is passed on as it comes, and an empty one is an error. */
  private async reply(body: Request, options: RequestOptions, onText: (delta: string) => void, spoken = false): Promise<Reply> {
    const { signal } = options
    // A missing key is said as it is, and not tried again.
    const key = this.opts.key()
    const kind = body.output_config?.effort === 'low' ? 'quick' : 'thorough'
    let retries = options.maxRetries ?? 2
    let wait = this.opts.backoffMs ?? 500
    let limit = body.max_tokens
    // One of each at most: the last things to try.
    let again = true
    let unsaid = false
    // Each refusal below changes the request, so this ends; the count is for a provider that answers without reason.
    for (let changes = 0; ; ) {
      if (signal?.aborted) throw aborted()
      const field = this.limitField
      const roomy = this.thinksAnyway
      const at = this.effort[kind]
      const effort = unsaid ? null : EFFORTS[kind][at]
      let failure: ModelError
      let retryAfterMs: number | null = null
      let passedOn = false
      const attempt = new Attempt(signal)
      try {
        const response = await this.send(this.request(body, field, limit, effort), key, attempt, options.timeout)
        if (response.ok) {
          const reply = await this.read(response, body, attempt, options, delta => ((passedOn = spoken), onText(delta)), spoken)
          // It took the request without it, so it was that.
          if (unsaid) this.effort[kind] = EFFORTS[kind].length - 1
          return reply
        }
        const refusal = await refusalOf(response, attempt)
        // Azure's content filter refuses the request itself: the model declined, as others say in a reply.
        if (refusal.code === 'content_filter') return { content: [], stop_reason: 'refusal' }
        failure = new ModelError(`${this.opts.label} answered HTTP ${refusal.status}${refusal.code ? ` (${refusal.code})` : ''}`, { status: refusal.status, detail: refusal.text, retryAfterMs: refusal.retryAfterMs })
        retryAfterMs = refusal.retryAfterMs
        // Some count the limit towards what an account may use a minute (413), or can still pay for (402).
        if ((refusal.status === 413 || (refusal.status === 402 && LIMIT.test(refusal.text))) && limit > ROOMY) {
          limit = Math.floor(limit / 2)
          continue
        }
        if ((refusal.status === 400 || refusal.status === 422) && changes++ < 10) {
          if (/tool_use_failed/.test(refusal.code + refusal.text)) {
            // The model wrote a tool call its server couldn't read: by chance, so once more.
            if (!again) throw failure
            again = false
            continue
          }
          if (refusal.text.includes(field) && UNKNOWN.test(refusal.text) && (this.limitField !== field || !this.renamed)) {
            // Another request may have learnt it meanwhile.
            if (this.limitField === field) {
              this.limitField = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
              this.renamed = true
            }
            continue
          }
          if (LIMIT.test(refusal.text) && limit > ROOMY) {
            limit = Math.floor(limit / 2)
            continue
          }
          if (effort !== null && /reasoning|thinking/i.test(refusal.text)) {
            // Another request may have learnt it meanwhile.
            if (this.effort[kind] === at) this.effort[kind] = UNKNOWN.test(refusal.text) ? EFFORTS[kind].length - 1 : at + 1
            continue
          }
          if (effort !== null) {
            // It doesn't say what is wrong. The level of thinking is the one thing here that services often don't know.
            unsaid = true
            continue
          }
        }
        if (!passing(refusal)) throw failure
      } catch (err) {
        if (signal?.aborted) throw aborted()
        if (err instanceof NoRoom && !roomy && limit < ROOMY) {
          this.thinksAnyway = true
          continue
        }
        // Once some of it has been said, it is not asked for again.
        if (err instanceof ModelError && !(err instanceof NotBegun) && !(err instanceof BrokeOff && !passedOn)) throw err
        failure = err instanceof ModelError ? err : new ModelError(`could not reach ${this.opts.label}${networkCode(err)}`)
        // Asking again would only have it load the model from the start.
        if (err instanceof NotBegun && this.opts.local) throw failure
      } finally {
        attempt.end()
      }
      if (retries-- <= 0) throw failure
      const longest = options.timeout === undefined ? RETRY_AFTER_MS.unhurried : RETRY_AFTER_MS.spoken
      if (retryAfterMs !== null && retryAfterMs > longest) throw failure
      await pause(retryAfterMs ?? wait * (1 - Math.random() * 0.25), signal)
      wait = Math.min(wait * 2, 8_000)
    }
  }

  /** The request in the Chat Completions form. */
  private request(body: Request, field: string, limit: number, effort: Effort): Record<string, unknown> {
    const system = typeof body.system === 'string' ? body.system : (body.system ?? []).map(block => block.text).join('\n\n')
    const tools = body.tool_choice?.type === 'none' ? [] : offered(body)
    return {
      model: body.model,
      messages: [
        // One, first, and "system": some know no "developer", and some take no second one.
        ...(system ? [{ role: 'system', content: system }] : []),
        ...body.messages.map(({ role, content }) => ({ role, content: typeof content === 'string' ? content : content.map(block => (block.type === 'text' ? block.text : '')).join('') })),
      ],
      [field]: limit >= ROOMY || (effort === 'none' && !this.thinksAnyway) ? limit : limit + THINKING_ROOM,
      ...(effort === null ? {} : { reasoning_effort: effort }),
      stream: true,
      ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: plainSchema(tool.input_schema) } })) } : {}),
    }
  }

  private async send(request: Record<string, unknown>, key: string, attempt: Attempt, timeout: number | undefined): Promise<Response> {
    const { baseUrl, local } = this.opts
    const starts = timeout === undefined ? undefined : local ? Math.max(timeout, this.opts.localStartsMs ?? LOCAL_STARTS_MS) : timeout
    const send = this.opts.fetch ?? fetch
    return attempt.within(starts, `${this.opts.label} did not begin its reply in time`, signal =>
      send(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
          // Azure takes a key only in a header of its own.
          ...(!key ? {} : /\.azure\.com$/i.test(new URL(baseUrl).hostname) ? { 'api-key': key } : { authorization: `Bearer ${key}` }),
        },
        body: JSON.stringify(request),
        // Followed, the key and the meeting's words would go where .env doesn't say.
        redirect: 'manual',
        signal,
      }),
    )
  }

  /** The reply, read as it streams, or whole where the service doesn't stream. */
  private async read(response: Response, body: Request, attempt: Attempt, options: RequestOptions, onText: (delta: string) => void, spoken: boolean): Promise<Reply> {
    const { label } = this.opts
    const tools = body.tool_choice?.type === 'none' ? [] : offered(body)
    const answer = new AnswerText(tools.map(tool => tool.name))
    const calls: { id: string; index: number | null; name: string; json: string; input?: Record<string, unknown> }[] = []
    let finish: string | null = null
    let refused = false
    let cached: number | undefined
    let size = 0

    const passOn = (text: string) => {
      if (text) onText(text)
    }
    const take = (data: unknown): void => {
      if (!isObject(data)) return
      const choice = Array.isArray(data.choices) && isObject(data.choices[0]) ? data.choices[0] : {}
      const error = data.error ?? choice.error ?? (data.object === 'error' ? data : undefined)
      if (error) {
        const { text, code, status } = errorOf(error)
        const again = code === 'tool_use_failed' || status === undefined || passing({ status, code })
        throw new (again ? BrokeOff : ModelError)(`${label} broke off its reply${code ? ` (${code})` : ''}`, { status, detail: text })
      }
      cached ??= cachedTokens(isObject(data.usage) ? data.usage : isObject(data.x_groq) && isObject(data.x_groq.usage) ? data.x_groq.usage : {})
      const delta = isObject(choice.delta) ? choice.delta : isObject(choice.message) ? choice.message : {}
      if (typeof delta.refusal === 'string' && delta.refusal) refused = true
      // Only what is its answer: thinking has fields of its own (reasoning, reasoning_content) or a part of another type.
      const text = typeof delta.content === 'string' ? delta.content : Array.isArray(delta.content) ? delta.content.map(part => (isObject(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('') : ''
      size += text.length
      if (text) passOn(answer.push(text))
      // Its thinking came as its answer, with no beginning to tell it by: no more of it is said.
      if (spoken && answer.leaked) throw new ModelError(`${label} sent the model's thinking as its answer: turn on the reasoning parser of the server it runs on`)
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isObject(call)) continue
        const made = isObject(call.function) ? call.function : {}
        const index = typeof call.index === 'number' ? call.index : null
        const id = typeof call.id === 'string' ? call.id : ''
        const name = typeof made.name === 'string' ? made.name : ''
        // Some leave out the index, some the id, and some send each call whole.
        let entry = index !== null ? calls.find(c => c.index === index && (!id || !c.id || c.id === id)) : id ? calls.find(c => c.id === id) : name ? undefined : calls.at(-1)
        if (!entry) calls.push((entry = { id, index, name: '', json: '' }))
        entry.name ||= name
        entry.id ||= id
        if (typeof made.arguments === 'string') entry.json += made.arguments
        else if (isObject(made.arguments)) entry.input = made.arguments
        size += typeof made.arguments === 'string' ? made.arguments.length : 0
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason
      if (size > MAX_REPLY) throw new ModelError(`${label} did not end its reply`)
    }

    // How long it may pause: only where someone waits for it. A server may send its headers, and only then load the model
    // or read the request, so on the owner's own computer the first words may take as long as the headers.
    const stalled = this.opts.stalledMs ?? STALLED_MS
    const pauses = options.timeout === undefined ? null : { first: this.opts.local ? Math.max(stalled, this.opts.localStartsMs ?? LOCAL_STARTS_MS) : stalled, then: stalled }
    if (/\bjson\b/i.test(response.headers.get('content-type') ?? '')) {
      const whole: unknown = parsed(await attempt.within(pauses?.first, `${label} stopped in the middle of its reply`, () => response.text()))
      if (whole === undefined) throw new ModelError(`${label} sent something that is no reply`)
      take(Array.isArray(whole) ? whole[0] : whole)
      finish ??= isObject(whole) && Array.isArray(whole.choices) && whole.choices.length ? 'stop' : null
    } else if (await attempt.events(response, pauses, `${label} stopped in the middle of its reply`, data => {
      const event = parsed(data)
      if (event === undefined) throw new ModelError(`${label} sent something that is no reply`)
      take(event)
    })) finish ??= 'stop'
    // Neither a reason nor the end it announces: cut off, and never taken for a short answer.
    if (finish === null) throw new BrokeOff(`${label} stopped in the middle of its reply`)
    if (finish === 'error' || finish === 'insufficient_system_resource') throw new BrokeOff(`${label} broke off its reply (${finish})`)

    const last = answer.end()
    passOn(last.text)
    const used: ToolCall[] = [...calls.map(call => ({ name: call.name, input: call.input ?? toolInput(call.json) })), ...last.calls]
    refused ||= finish === 'content_filter'
    const cut = finish === 'length' || finish === 'model_length'
    if (cut && !refused && !answer.text.trim()) throw new NoRoom(`${label} gave no answer: the model reached the length limit first`)
    // Silence, with nobody told why, is the one thing worse than an error.
    if (spoken && !refused && !answer.text.trim() && !used.some(call => usable(call, tools))) throw new ModelError(`${label} gave no answer`)
    return {
      content: [
        ...(answer.text ? [{ type: 'text', text: answer.text, citations: null } as Anthropic.TextBlock] : []),
        ...used.map((call, i) => ({ type: 'tool_use', id: calls[i]?.id || `call_${i}`, name: call.name, input: call.input }) as Anthropic.ToolUseBlock),
      ],
      stop_reason: refused ? 'refusal' : cut ? 'max_tokens' : used.length ? 'tool_use' : 'end_turn',
      usage: { cache_read_input_tokens: cached },
    }
  }
}

/** The service didn't begin its reply in time. */
class NotBegun extends ModelError {}

/** The reply broke off for a reason that may pass. */
class BrokeOff extends ModelError {}

/** The reply reached its limit before the answer began: spent on thinking, as a rule. */
class NoRoom extends ModelError {}

/** One request on the wire: given up when the caller gives up, when it takes too long, and at the latest when it is done with. */
class Attempt {
  private readonly stop = new AbortController()
  private readonly signal: AbortSignal
  private late = false
  constructor(signal: AbortSignal | undefined) {
    this.signal = signal ? AbortSignal.any([signal, this.stop.signal]) : this.stop.signal
  }

  /** What run gives, or NotBegun with the message if that takes longer than ms. */
  async within<T>(ms: number | undefined, message: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.late = false
    const timer = ms === undefined ? undefined : setTimeout(() => ((this.late = true), this.stop.abort()), ms)
    try {
      return await run(this.signal)
    } catch (err) {
      if (this.late) throw new NotBegun(message)
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /** Reads a stream of server-sent events: true once "[DONE]" comes, false when it ends without. pauses: the longest wait (ms) for the first event, and between two. */
  async events(response: Response, pauses: { first: number; then: number } | null, stalled: string, onData: (data: string) => void): Promise<boolean> {
    const reader = response.body?.getReader()
    if (!reader) return false
    const decoder = new TextDecoder()
    let line = ''
    let data: string[] = []
    let size = 0
    let done = false
    let until = performance.now() + (pauses?.first ?? 0)
    const event = () => {
      const text = data.join('\n')
      data = []
      size = 0
      // Only an event counts: some send comments for minutes while the request waits its turn.
      if (text.trim() && pauses) until = performance.now() + pauses.then
      if (text.trim() === '[DONE]') done = true
      else if (text.trim()) onData(text)
    }
    const lines = (text: string) => {
      line += text
      const whole = line.split('\n')
      line = whole.pop()!
      if (line.length > MAX_REPLY) throw new ModelError(stalled)
      for (const raw of whole) {
        const one = raw.replace(/\r$/, '')
        if (!one) event()
        // Lines that start with ":" are only there to keep the connection open.
        else if (one.startsWith('data:')) {
          data.push(one.slice(one[5] === ' ' ? 6 : 5))
          if ((size += one.length) > MAX_REPLY) throw new ModelError(stalled)
        }
        if (done) return
      }
    }
    try {
      while (!done) {
        const { value, done: ended } = await this.within(pauses ? Math.max(0, until - performance.now()) : undefined, stalled, () => reader.read())
        if (ended) {
          lines(`${decoder.decode()}\n\n`)
          break
        }
        lines(decoder.decode(value, { stream: true }))
      }
    } catch (err) {
      if (err instanceof NotBegun) throw new ModelError(err.message)
      if (err instanceof ModelError || this.signal.aborted) throw err
      throw new BrokeOff(`${stalled}${networkCode(err)}`)
    }
    if (done) this.finished = drain(reader)
    return done
  }
  private finished: Promise<void> | null = null

  /** Lets go of the connection: at once, unless the reply came to its end, when the connection can serve the next question. */
  end(): void {
    if (this.finished) void this.finished.then(() => this.stop.abort())
    else this.stop.abort()
  }
}

/** Reads to the end of a body whose last event has come, for a second at most, so its connection can be used again. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const enough = new Promise<{ done: true }>(resolve => setTimeout(() => resolve({ done: true }), 1_000).unref())
  try {
    while (!(await Promise.race([reader.read(), enough])).done);
  } catch {
    // The reply is complete whatever becomes of its connection.
  }
}

const offered = (body: Request): Anthropic.Tool[] => (body.tools ?? []).filter((tool): tool is Anthropic.Tool => 'input_schema' in tool)

/** A tool's schema without what some services refuse and none needs: Alex's own code checks what it gets. */
function plainSchema(schema: Anthropic.Tool.InputSchema): Record<string, unknown> {
  const { additionalProperties: _, ...rest } = schema as Record<string, unknown>
  return rest
}

/** Whether a call can be acted on: a tool that was offered, with the one thing it can't do without, which its schema names first. */
function usable(call: ToolCall, tools: readonly Anthropic.Tool[]): boolean {
  const tool = tools.find(t => t.name === call.name)
  return !!tool && (tool.input_schema.required ?? []).slice(0, 1).every(key => typeof call.input[key] === 'string' && (call.input[key] as string).trim() !== '')
}

function cachedTokens(usage: Record<string, unknown>): number | undefined {
  const details = isObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details.cached_tokens : undefined
  const count = details ?? usage.prompt_cache_hit_tokens
  return typeof count === 'number' ? count : undefined
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What an error object says, in any of the shapes services give one. */
function errorOf(error: unknown): { text: string; code: string; status?: number } {
  if (typeof error === 'string') return { text: error, code: '' }
  if (!isObject(error)) return { text: '', code: '' }
  const { message, detail, code, type, param, status } = error
  const text = [typeof message === 'string' ? message : '', detail === undefined ? '' : JSON.stringify(detail), typeof param === 'string' ? param : ''].filter(Boolean).join(' ')
  const short = [code, type, status].find(c => typeof c === 'string' && /^[\w.-]{1,40}$/.test(c)) as string | undefined
  const http = [code, status].find(c => typeof c === 'number' && c >= 400 && c < 600) as number | undefined
  return { text, code: short ?? '', ...(http === undefined ? {} : { status: http }) }
}

/** Why the service refused, from its reply's body, whatever that is. */
async function refusalOf(response: Response, attempt: Attempt): Promise<Refusal> {
  let raw = ''
  try {
    raw = (await attempt.within(5_000, '', () => response.text())).slice(0, 20_000)
  } catch {
    // The status says enough.
  }
  let body = parsed(raw)
  if (Array.isArray(body)) body = body[0]
  const outer = isObject(body) ? body : {}
  const error = errorOf(outer.error ?? outer)
  const code = error.code || (typeof outer.code === 'string' && /^[\w.-]{1,40}$/.test(outer.code) ? outer.code : '')
  return { status: response.status, text: error.text || (body === undefined ? raw.slice(0, 300) : ''), code, retryAfterMs: retryAfter(response.headers) }
}

/**
 * Whether the same request may well do in a moment. Not when the account is out of credit, which some also call "too many
 * requests": by its code alone, since Groq and Gemini speak of billing in the message of every rate limit.
 */
const passing = ({ status, code }: { status: number; code: string }): boolean => (status === 408 || status === 409 || status === 429 || status >= 500) && !/insufficient_quota|billing/i.test(code)

function retryAfter(headers: Headers): number | null {
  const ms = Number.parseFloat(headers.get('retry-after-ms') ?? '')
  if (ms >= 0) return ms
  const given = headers.get('retry-after')
  if (!given) return null
  const after = /^[\d.]+$/.test(given.trim()) ? Number(given) * 1000 : Date.parse(given) - Date.now()
  return Number.isFinite(after) ? Math.max(0, after) : null
}

/** " (ECONNREFUSED)", when the network says what went wrong: its code, and nothing else of the error. */
function networkCode(err: unknown): string {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } }
  const found = [cause?.code, code].find(c => typeof c === 'string' && /^[A-Z0-9_]{1,40}$/.test(c))
  return found ? ` (${found as string})` : ''
}

const aborted = () => new ModelError('the request was given up')

/** Waits, or throws as soon as the caller gives up. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted())
    const stop = () => (clearTimeout(timer), reject(aborted()))
    const timer = setTimeout(() => (signal?.removeEventListener('abort', stop), resolve()), ms)
    signal?.addEventListener('abort', stop, { once: true })
  })
}
