// ElevenLabs streaming text-to-speech, returned as 16 kHz mono PCM16 to match the page's playback.
import { setTimeout as sleep } from 'node:timers/promises'
import { config, required } from '../config.ts'
import { LANGUAGE, type LanguageCode } from '../languages.ts'
import { liveFetch } from '../live-fetch.ts'

export const TTS_MODEL = 'eleven_flash_v2_5'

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
  return `ElevenLabs ${status}${/^[\w.-]{1,60}$/.test(code) ? ` (${code})` : ''}`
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
}

/** VOICE_SPEED and VOICE_STABILITY, where set. */
export type VoiceSettings = typeof config.voice

/** The most of what was just said that goes with a request (characters): the last sentence or two are what the tune follows. */
export const PREVIOUS_CHARS = 400

/** Speaks a line. previous: what was said straight before it, in the same answer. */
export type Speak = (text: string, signal?: AbortSignal, previous?: string) => AsyncGenerator<Buffer>
/** ElevenLabs, as the session uses it when nothing else is given. */
export const speakLive: Speak = (text, signal, previous) => synthesize(text, signal, TTS_MODEL, { previous })

/**
 * Speaks text in the configured voice. A request that fails before any audio came is made once more: a busy or failing
 * ElevenLabs, a dropped connection, or no audio in FIRST_AUDIO_MS. Not one it refused for what it is (a wrong key, no
 * credit left), nor one that failed partway: the meeting has heard its start. `model` is for npm run flux-probe's other
 * clips only: the service uses TTS_MODEL.
 */
export async function* synthesize(text: string, signal?: AbortSignal, model = TTS_MODEL, opts: TtsOptions = {}): AsyncGenerator<Buffer> {
  const language = opts.language ?? LANGUAGE
  const voice = opts.voice ?? config.voice
  const previous = opts.previous?.trim().slice(-PREVIOUS_CHARS).toWellFormed()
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
      const res = await (opts.fetch ?? liveFetch)(ttsUrl(required('ELEVENLABS_VOICE_ID')), {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, late.signal]) : late.signal,
        headers: {
          'xi-api-key': required('ELEVENLABS_API_KEY'),
          'content-type': 'application/json',
          accept: 'audio/pcm',
        },
        body,
      })
      if (!res.ok || !res.body) throw new RefusedError(res.status, await res.text().catch(() => ''))
      for await (const chunk of wholeSamples(res.body as unknown as AsyncIterable<Uint8Array>)) {
        heard = true
        clearTimeout(timer)
        yield chunk
      }
      return
    } catch (err) {
      const refused = err instanceof RefusedError
      if (again || heard || signal?.aborted || (refused && err.status !== 429 && err.status < 500)) throw err
      // Never the text it was to speak: only what failed.
      console.warn(`[tts] ${late.signal.aborted ? (late.signal.reason as Error).message : (err as Error).message}: trying once more`)
      if (refused) await sleep(opts.retryWaitMs ?? RETRY_WAIT_MS, undefined, { signal }).catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }
}
