// ElevenLabs' Default voices, which it withdraws at the end of 2026, each with the replacement it suggests:
// https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices (read 2026-12-24).
// A voice that has gone is easy to miss: the assistant's fixed lines go on playing from data/tts-cache, so it would join
// and greet a meeting, then answer nothing.
import { WORDS } from './commands.ts'

/** By voice id: its name, then its suggested replacement's name and id. */
const DEFAULT_VOICES: Readonly<Record<string, readonly [name: string, instead: string, insteadId: string]>> = {
  CwhRBWXzGAHq8TQ4Fs17: ['Roger', 'Darian - Warm Grounded Storyteller', 'gOupLcAkjEnguROwi4oS'],
  EXAVITQu4vr4xnSDxMaL: ['Sarah', 'Talia - Warm Soft Guide', 'OZ0L6eISlOejga3XjDFt'],
  FGY2WhTYpPnrIDTdsKH5: ['Laura', 'Elara - Crisp Pro Narrator', 'WQP7cQUF5aAS6Axh5yaa'],
  IKne3meq5aSn9XLyUdCD: ['Charlie', 'Baxter - Dry Calm Aussie', 'jSuBIjxMKhqIfb0wCK1F'],
  JBFqnCBsd6RMkjVDRZzb: ['George', 'Eldrin - Crisp British Baritone', '6WwXjDDEMyNmFG95zycZ'],
  N2lVS1w4EtoT3dr4eOWO: ['Callum', 'Callum - Husky Trickster', 'fs2OqxduwXgp9foh2xjK'],
  SAz9YHcvj6GT2YYXdXww: ['River', 'Elowen - Upbeat Modern Narrator', 'dvbL7qkNGZY1IqPGZAjM'],
  SOYHLrjzK2X1ezoPC6cr: ['Harry', 'Kaelen - Amateur Warrior', '10NkTYmU7tSz3Kkl3Lex'],
  TX3LPaxmHKxFdv7VOQHJ: ['Liam', 'Lawrence - Bright and Informative', 'ktkP7Nsj67dw2zcplQYt'],
  Xb7hH8MSUJpSbSDYk0k2: ['Alice', 'Alicia - Polished Global Anchor', 'BFd5oBc2DDna33pSi4Gf'],
  XrExE9yKIg1WjnnlVkGX: ['Matilda', 'Maisie - Friendly Casual Neighbor', 'QtY3JBOUKEB5xzrRfOKc'],
  bIHbv24MWmeRgasZH58o: ['Will', 'Warren - Effortless and Cool', '7QN34D2r3hCNwbOYIeK0'],
  cgSgspJ2msm6clMCkdW9: ['Jessica', 'Jade - Upbeat and Natural', 'g7LVvkPWALzPxOQbF6OE'],
  cjVigY5qzO86Huf0OWal: ['Eric', 'Eddie - Natural and Helpful', 'l7kNoIfnJKPg7779LI2t'],
  iP95p4xoKVk53GoZ742B: ['Chris', 'Caleb - Trusted Guide', 'AaOhDHYJ1XLZk74lXhdE'],
  nPczCjzI2devNBz1zQrb: ['Brian', 'Sawyer - Midnight Storyteller', '8dEUmyPMdDdK91vboYih'],
  onwK4e9ZLuTAKqWW03F9: ['Daniel', 'Finley - Articulate Anchor', 'fnYMz3F5gMEDGMWcH1ex'],
  pFZP5JQG7iQjIQuC4Bku: ['Lily', 'Florence - Atmospheric Storyteller', '22N9cF8z0o7y23njdyaY'],
  pqHfZKP75CvOlQylNhV4: ['Bill', 'Wyatt - Seasoned Mentor', 'FrS6cKLB1wg4WYgPa9GW'],
}

/** What to tell the owner when ELEVENLABS_VOICE_ID is one of them, or ''. */
export function defaultVoiceProblem(voiceId: string | undefined): string {
  const id = voiceId?.trim() ?? ''
  const voice = Object.hasOwn(DEFAULT_VOICES, id) ? DEFAULT_VOICES[id] : undefined
  if (!voice) return ''
  const [name, instead, insteadId] = voice
  return (
    `ELEVENLABS_VOICE_ID is ${name}, one of ElevenLabs' Default voices, which ElevenLabs says expire on 31 December 2026. ` +
    'Once it has gone, the assistant can still greet a meeting, from the audio it keeps, but not answer in it. ' +
    `ElevenLabs suggests ${instead} (${insteadId}), which needs a paid plan: listen to it, or choose another (${WORDS.doc('make-it-yours')}, "The voice").`
  )
}
