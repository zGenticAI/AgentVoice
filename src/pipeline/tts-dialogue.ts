// ElevenLabs' v4 Turbo voice (VOICE_MODEL=v4-turbo). ElevenLabs offers it for live speech over its Text to Dialogue
// websocket, not the streaming request Flash uses (src/pipeline/tts.ts), so each line gets a connection of its own: the
// voice, the line, close_socket, then audio until is_final.
// https://elevenlabs.io/docs/overview/models#eleven-v4-turbo,
// https://elevenlabs.io/docs/api-reference/text-to-dialogue/ttd-websocket (read 2026-12-24)
import type { IncomingMessage } from 'node:http'
import WebSocket from 'ws'
import type { Expression } from '../brain/expressions.ts'

/** With audio already coming, how long the next message may take before the line is given up (ms). */
const GAP_MS = 10_000
/** A connection ready for the next line is told to stay open this often (ms): ElevenLabs closes one it hears nothing on for 20 s. */
const KEEP_ALIVE_MS = 8_000
/** How long one is kept with no line to say (ms), as the connections of src/live-fetch.ts are. */
const SPARE_MS = 5 * 60_000
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024

export interface DialogueVoice {
  voiceId: string
  key: string
  model: string
  /** language_code, or '' to let the text say. */
  language: string
  zeroRetention: boolean
  stability?: number
}

export interface DialogueOptions {
  signal: AbortSignal
  /** The expression the line opens with: the one direction the voice is ever given. */
  tone?: Expression
  /** Have a connection ready for the next line too, so that it needn't wait for one: for the service, which goes on. */
  keepSpare?: boolean
  /** Not the connection kept ready: that one may have died unseen. */
  fresh?: boolean
  /** Opens a connection. By default to ElevenLabs; a test passes its own. */
  connect?: (url: string, key: string) => WebSocket
  gapMs?: number
}

/** ElevenLabs refused the connection, with an HTTP status, or the line, with an error code of its own. */
export class DialogueRefused extends Error {
  constructor(
    readonly status: number | null,
    /** The reply, or {"error": its code}: the caller logs the code alone. */
    readonly body: string,
  ) {
    super('ElevenLabs refused the line')
  }
}

export function dialogueUrl(voice: DialogueVoice): string {
  const params = new URLSearchParams({ model_id: voice.model, output_format: 'pcm_16000' })
  if (voice.language) params.set('language_code', voice.language)
  if (voice.zeroRetention) params.set('enable_logging', 'false')
  return `wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?${params}`
}

/** The first message of a connection: the voice, and its stability where set. v4 takes no speed. */
const register = (voice: DialogueVoice) => ({
  voices: [voice.voiceId],
  ...(voice.stability === undefined ? {} : { voice_settings: { stability: voice.stability } }),
})

/**
 * The line as v4 may be given it: words in square brackets are directions to it ("[whispering]"), which it acts out and
 * doesn't say. The words stay, without the brackets: what is said in a meeting never steers the voice.
 */
export const withoutDirections = (text: string): string => text.replace(/[[\]]+/g, ' ').replace(/\s+/g, ' ').trim()

const live = (url: string, key: string) =>
  new WebSocket(url, { headers: { 'xi-api-key': key }, handshakeTimeout: 5_000, perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES })

/** One connection: open, or opening, with its voice registered as soon as it is. */
class Line {
  readonly ws: WebSocket
  /** Resolves once the voice is registered; rejects if the connection never opens. */
  readonly ready: Promise<void>

  constructor(voice: DialogueVoice, connect: NonNullable<DialogueOptions['connect']>) {
    this.ws = connect(dialogueUrl(voice), voice.key)
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', () => {
        this.ws.send(JSON.stringify(register(voice)))
        resolve()
      })
      this.ws.once('unexpected-response', (_req, res: IncomingMessage) => {
        let body = ''
        res.on('data', (piece: Buffer) => void (body.length < 10_000 && (body += piece)))
        const refused = () => {
          reject(new DialogueRefused(res.statusCode ?? 0, body))
          this.ws.terminate()
        }
        res.once('end', refused)
        res.once('error', refused)
      })
      this.ws.on('error', reject)
      this.ws.once('close', () => reject(new Error('ElevenLabs closed the connection')))
    })
    // Whoever takes the line hears of it: until then, nobody does.
    this.ready.catch(() => {})
  }

  get usable(): boolean {
    return this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING
  }
}

/** The connection kept ready for the next line, if any. */
let spare: { line: Line; for: string; done: () => void } | null = null

function keepSpare(voice: DialogueVoice, connect: NonNullable<DialogueOptions['connect']>): void {
  closeSpare()
  const line = new Line(voice, connect)
  let heard = true
  line.ws.on('pong', () => (heard = true))
  // One that died unseen (a sleeping laptop, another network) answers no ping.
  const alive = setInterval(() => {
    if (line.ws.readyState !== WebSocket.OPEN) return
    if (!heard) return void line.ws.terminate()
    heard = false
    line.ws.ping()
    line.ws.send(JSON.stringify({ keep_alive: true }))
  }, KEEP_ALIVE_MS)
  const old = setTimeout(closeSpare, SPARE_MS)
  alive.unref()
  old.unref()
  spare = { line, for: JSON.stringify(voice), done: () => (clearInterval(alive), clearTimeout(old)) }
}

function takeSpare(voice: DialogueVoice): Line | null {
  if (!spare) return null
  if (spare.for !== JSON.stringify(voice) || !spare.line.usable) {
    closeSpare()
    return null
  }
  const { line, done } = spare
  done()
  spare = null
  return line
}

/** Closes the connection kept ready, if any. */
export function closeSpare(): void {
  spare?.done()
  spare?.line.ws.terminate()
  spare = null
}

/** Speaks a line in v4's voice: its audio, as it comes. */
export async function* dialogue(text: string, voice: DialogueVoice, opts: DialogueOptions): AsyncGenerator<Uint8Array> {
  const { signal, connect = live, gapMs = GAP_MS } = opts
  signal.throwIfAborted()
  if (opts.fresh) closeSpare()
  const line = takeSpare(voice) ?? new Line(voice, connect)
  const { ws } = line

  const audio: Buffer[] = []
  let over: { error?: Error } | null = null
  let wake = () => {}
  let gap: NodeJS.Timeout | undefined
  const end = (error?: Error) => {
    over ??= { error }
    wake()
  }
  const onAbort = () => end(signal.reason as Error)
  signal.addEventListener('abort', onAbort, { once: true })
  let heard = false
  ws.on('message', data => {
    let msg: { audio?: unknown; is_final?: unknown; error?: unknown }
    try {
      msg = JSON.parse(String(data)) ?? {}
    } catch {
      return end(new Error('ElevenLabs sent something other than JSON'))
    }
    // Only its code is kept: the message beside it can quote the line.
    if (msg.error) return end(new DialogueRefused(null, JSON.stringify({ detail: { code: msg.error } })))
    if (typeof msg.audio === 'string' && msg.audio) {
      heard = true
      audio.push(Buffer.from(msg.audio, 'base64'))
      wake()
    }
    clearTimeout(gap)
    if (msg.is_final === true) return end()
    if (heard) gap = setTimeout(() => end(new Error(`ElevenLabs stopped partway (nothing for ${gapMs / 1000} s)`)), gapMs)
  })
  // A connection that never opened says why itself (ready), such as a refusal's status.
  const broken = (err: Error) => void line.ready.then(() => end(err), end)
  ws.on('close', code => broken(new Error(`ElevenLabs closed the connection before the line was done (${code})`)))
  ws.on('error', broken)
  line.ready.then(() => {
    if (over) return
    ws.send(JSON.stringify({ inputs: [{ text: `${opts.tone ? `[${opts.tone}] ` : ''}${withoutDirections(text)}`, voice_id: voice.voiceId }] }))
    ws.send(JSON.stringify({ close_socket: true }))
  }, end)

  try {
    let first = true
    for (;;) {
      const piece = audio.shift()
      if (piece) {
        if (first && opts.keepSpare) keepSpare(voice, connect)
        first = false
        yield piece
        // Talked over: what has come already is not played either.
        signal.throwIfAborted()
        continue
      }
      if (over) {
        const { error } = over as { error?: Error }
        if (error) throw error
        return
      }
      await new Promise<void>(resolve => (wake = resolve))
    }
  } finally {
    clearTimeout(gap)
    signal.removeEventListener('abort', onAbort)
    // The rest of a line nobody hears any more is not made.
    ws.terminate()
  }
}
