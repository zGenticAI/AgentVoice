// ElevenLabs streaming text-to-speech, returned as 16 kHz mono PCM16 to match the page's playback. Flash comes from its
// streaming request, here; v4 Turbo from a websocket (src/pipeline/tts-dialogue.ts).
import { setTimeout as sleep } from 'node:timers/promises'
import type { Expression } from '../brain/expressions.ts'
import { VOICE_MODELS, config, required } from '../config.ts'
import { LANGUAGE, type LanguageCode } from '../languages.ts'
import { liveFetch } from '../live-fetch.ts'
import { type DialogueOptions, DialogueRefused, dialogue } from './tts-dialogue.ts'

/** The voice model unless VOICE_MODEL names another (config.voiceModel). */
export const TTS_MODEL = VOICE_MODELS.flash

/** ElevenLabs starts to speak well within a second. With no audio after this long (ms), the request is given up. */
export const FIRST_AUDIO_MS = 5_000
/** How long to wait before asking again when ElevenLabs said it is busy or failing (ms). */
export const RETRY_WAIT_MS = 250

/**
 * The streaming address. By default ElevenLabs keeps each request, Alex's spoken audio included, in
 * the account's history. enable_logging=false is its zero retention mode, which "may only be used by
 * enterprise customers", so it is sent only when ELEVENLABS_ZERO_RETENTION=true says the account has it.
 * https://elevenlabs.io/docs/api-reference/text-to-speech/stream
 */
export function ttsUrl(voiceId: string, zeroRetention = config.elevenLabsZeroRetention): string {
  const params = new URLSearchParams({ output_format: 'pcm_16000' })
  if (zeroRetention) params.set('enable_logging', 'false')
  return `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?${params}`
}

/**
 * A failed request as the log gets it: the status, and ElevenLabs' short error code if its reply has one
 * ({"detail":{"status":"quota_exceeded",...}}), never the rest of the reply, which can quote the text it was asked to
 * speak: the assistant's answer, which comes from the meeting.
 */
export function ttsError(status: number, body: string): string {
  let code = ''
  try {
    const detail = JSON.parse(body)?.detail
    code = String(detail?.status ?? detail?.code ?? '')
  } catch {
    // Not JSON: nothing of it is kept.
  }
  return `ElevenLabs ${status || 'refused the line'}${/^[\w.-]{1,60}$/.test(code) ? ` (${code})` : ''}`
}

/** Re-chunks a byte stream so every chunk holds whole 16-bit samples. */
export async function* wholeSamples(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  let carry: Buffer | null = null
  for await (const piece of source) {
    let buf = Buffer.from(piece)
    if (carry) {
      buf = Buffer.concat([carry, buf])
      carry = null
    }
    if (buf.length % 2 === 1) {
      carry = buf.subarray(buf.length - 1)
      buf = buf.subarray(0, buf.length - 1)
    }
    if (buf.length) yield buf
  }
}

/** ElevenLabs answered with an error. */
class RefusedError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(ttsError(status, body))
  }
}

/** Flash's audio, from ElevenLabs' streaming request. */
async function* streamed(body: string, signal: AbortSignal, send: typeof fetch): AsyncGenerator<Uint8Array> {
  const res = await send(ttsUrl(required('ELEVENLABS_VOICE_ID')), {
    method: 'POST',
    signal,
    headers: {
      'xi-api-key': required('ELEVENLABS_API_KEY'),
      'content-type': 'application/json',
      accept: 'audio/pcm',
    },
    body,
  })
  if (!res.ok || !res.body) throw new RefusedError(res.status, await res.text().catch(() => ''))
  yield* res.body as unknown as AsyncIterable<Uint8Array>
}

/** What a test can replace. */
export interface TtsOptions {
  fetch?: typeof fetch
  firstAudioMs?: number
  retryWaitMs?: number
  /** The language of the text: the meetings', unless given. Flux probe clips are English. */
  language?: LanguageCode
  /** What the assistant has just said, straight before this text: the voice carries on from it, rather than start afresh. */
  previous?: string
  /** How the voice speaks: as .env sets it, unless given. */
  voice?: VoiceSettings
  /** For v4: the expression the line opens with. Flash has none, and is never told of it. */
  tone?: Expression
  /** For v4: keep a connection ready for the next line. */
  keepSpare?: boolean
  connect?: DialogueOptions['connect']
}

/** VOICE_SPEED and VOICE_STABILITY, where set. */
export type VoiceSettings = typeof config.voice

/** The most of what was just said that goes with a request (characters): the last sentence or two are what the tune follows. */
export const PREVIOUS_CHARS = 400

/** Speaks a line. previous: what was said straight before it, in the same answer. tone: the expression it opens with, for a voice that can act it out. */
export type Speak = (text: string, signal?: AbortSignal, previous?: string, tone?: Expression) => AsyncGenerator<Buffer>
/** ElevenLabs, as the session uses it when nothing else is given. */
export const speakLive: Speak = (text, signal, previous, tone) => synthesize(text, signal, config.voiceModel, { previous, tone, keepSpare: true })

/**
 * Speaks text in the configured voice. A request that fails before any audio came is made once more: a busy or failing
 * ElevenLabs, a dropped connection, or no audio in FIRST_AUDIO_MS. Not one it refused for what it is (a wrong key, no
 * credit left), nor one that failed partway: the meeting has heard its start. `model` is for npm run flux-probe's
 * clips only: the service uses VOICE_MODEL's.
 */
export async function* synthesize(text: string, signal?: AbortSignal, model: string = config.voiceModel, opts: TtsOptions = {}): AsyncGenerator<Buffer> {
  const language = opts.language ?? LANGUAGE
  const voice = opts.voice ?? config.voice
  const previous = opts.previous?.trim().slice(-PREVIOUS_CHARS).toWellFormed()
  // Which of the two ways the model comes by. v4 Turbo is not told what was said just before: it has no field for it.
  const audio = (stop: AbortSignal, again: boolean) =>
    model.startsWith('eleven_v4')
      ? dialogue(
          text,
          {
            voiceId: required('ELEVENLABS_VOICE_ID'), key: required('ELEVENLABS_API_KEY'), model,
            language: language === 'en' ? '' : language, zeroRetention: config.elevenLabsZeroRetention, stability: voice.stability,
          },
          { signal: stop, fresh: again, tone: opts.tone, keepSpare: opts.keepSpare, connect: opts.connect },
        )
      : streamed(body, stop, opts.fetch ?? liveFetch)
  const body = JSON.stringify({
    text,
    model_id: model,
    ...(language === 'en' ? {} : { language_code: language }),
    ...(previous ? { previous_text: previous } : {}),
    ...(Object.keys(voice).length ? { voice_settings: voice } : {}),
  })
  for (let again = false; ; again = true) {
    let heard = false
    const late = new AbortController()
    const firstAudioMs = opts.firstAudioMs ?? FIRST_AUDIO_MS
    const timer = setTimeout(() => late.abort(new Error(`ElevenLabs sent no audio in ${firstAudioMs / 1000} s`)), firstAudioMs)
    try {
      for await (const chunk of wholeSamples(audio(signal ? AbortSignal.any([signal, late.signal]) : late.signal, again))) {
        heard = true
        clearTimeout(timer)
        yield chunk
      }
      return
    } catch (thrown) {
      const err = thrown instanceof DialogueRefused ? new RefusedError(thrown.status ?? 0, thrown.body) : thrown
      const refused = err instanceof RefusedError
      if (again || heard || signal?.aborted || (refused && err.status !== 429 && err.status > 0 && err.status < 500)) throw err
      // Never the text it was to speak: only what failed.
      console.warn(`[tts] ${late.signal.aborted ? (late.signal.reason as Error).message : (err as Error).message}: trying once more`)
      if (refused) await sleep(opts.retryWaitMs ?? RETRY_WAIT_MS, undefined, { signal }).catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }
}
