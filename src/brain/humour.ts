// When the assistant may take a joke (HUMOUR). It never starts one: it may answer someone who is plainly joking with it, in a
// few words about itself, and what it says then is Claude's (Brain.lightReply, and a rule for its answers in
// brain.ts). Whether someone is joking is read from the words alone, never from how a voice sounds. The owner turns it off
// for good (HUMOUR=0) or for one meeting, with a line in its brief ("Humour: off"), and anyone in the meeting can
// ("Alex, no jokes").
import { type AgentName, fold, identity } from '../identity.ts'
import { type LanguagePack, PACK } from '../languages.ts'
import { spoken } from './spoken.ts'

/** After one light line of its own, how long before the next (ms), and the most of them in a meeting. */
export const LIGHT_GAP_MS = 60_000
export const LIGHT_MOST = 5
/** A light line longer than this (characters) is no quick word, so it isn't said. */
export const LIGHT_CHARS = 140

/** The light lines a meeting has had: across the sessions of it, as the raised hand's are. */
export interface LightRecord {
  at: number
  count: number
}
export const mayBeLight = (had: LightRecord, now: number): boolean => had.count < LIGHT_MOST && now - had.at >= LIGHT_GAP_MS

/**
 * Whether what the owner wrote for the meeting (its brief, or what was added to it) turns jokes off: a line of its own such as
 * "Humour: off", "- Humor: none" or "No jokes". Read as widely as that: wrongly read, it only keeps the assistant plain.
 */
export function plainByBrief(...texts: readonly string[]): boolean {
  return offInBrief('humou?r|jokes', 'no (?:humou?r|jokes|joking)', texts)
}

/** Whether one of the owner's texts has a line that turns something off: "<what>: off" and the like, or the phrase given. */
export function offInBrief(what: string, phrase: string, texts: readonly string[]): boolean {
  const [mark, gap] = ['(?:[^\\p{L}\\p{N}\\n]|\\d+[.)])*', '[^\\p{L}\\p{N}\\n:=]*']
  const off = new RegExp(`^${mark}(?:(?:${what})${gap}(?:(?:[:=]|(?:is|are)\\b)${gap}(?:off|no|none|never|0|false)|off)|${phrase})(?![\\p{L}\\p{N}])`, 'imu')
  return texts.some(text => off.test(text))
}

const POLITE = /^(?:(?:please|ok|okay|hey|no(?! (?:more |further )?(?:jok|humou?r|banter))|alright|right|well|so|and|now|sorry|can you|could you|would you|just|lets) )*/
const END = '(?: (?:please|now|today|here|ok|okay|thanks|thank you|for now|from now on|(?:in|during|for) (?:this|the) (?:meeting|call)|any ?more|at all|again|about (?:that|this|it)))*$'
const JOKES = '(?:jokes?|joking|humou?r|banter)'
const OFF = new RegExp(
  `^(?:no (?:more |further )?(?!joke\\b)${JOKES}|(?:stop|quit|enough|cut|drop|skip)(?: out| with| of)? (?:the |your |making )?${JOKES}(?: around)?|` +
    'stop (?:being|trying to be) funny|(?:dont|do not) (?:joke|be funny|(?:make|crack) (?:any )?(?:more )?jokes)(?: around)?|(?:keep it|be|stay) serious)' + END,
)
const ON = new RegExp(
  '^(?:you (?:can|may)|feel free to|its (?:ok|okay|fine) to|go ahead and) (?:joke|be funny|(?:make|crack|tell) jokes)(?: around)?' + END + `|^(?:jokes are|humou?r is) (?:ok|okay|fine|allowed|back on|welcome)${END}`,
)

/**
 * What a line asks of the assistant: its words without the name, which opens it (after polite words) or ends it. Null when the
 * name is not in it, or is anywhere else. polite: takes the polite words off.
 */
export function saidToIt(names: ReadonlySet<string>, line: string, apostrophe: '' | ' ', polite: (words: string) => string): string | null {
  const words = [...fold(line).replace(/['’]/g, apostrophe).matchAll(/[\p{L}\p{N}]+/gu)].map(m => m[0])
  const at = words.findIndex(w => names.has(w))
  if (at < 0) return null
  if (at === words.length - 1) return polite(words.slice(0, at).join(' '))
  return polite(`${words.slice(0, at).join(' ')} `.trimStart()) === '' ? polite(words.slice(at + 1).join(' ')) : null
}

/** Reads a line as "Alex, no jokes" ('off') or "Alex, you can joke again" ('on'), said to it by name and as all of the line. Else null. */
export function makeJokesRequest(agent: AgentName, pack: LanguagePack | null = PACK): (line: string) => 'off' | 'on' | null {
  const names = new Set([agent.name, ...agent.variants].map(fold))
  // What it leaves out can also open a phrase ("du darfst wieder scherzen"), so the pack's phrases go through it too.
  const local = (words: string): string => {
    const { please, tails, calls } = pack!.words
    const extra = [...please, ...tails, ...calls]
    let rest = words.trim()
    for (let cut = true; cut; ) {
      cut = false
      for (const p of extra) {
        if (rest === p) return ''
        if (rest.startsWith(`${p} `)) [rest, cut] = [rest.slice(p.length + 1), true]
        if (rest.endsWith(` ${p}`)) [rest, cut] = [rest.slice(0, -p.length - 1), true]
      }
    }
    return rest
  }
  const [off, on] = pack ? [pack.words.noJokes, pack.words.jokesAgain].map(phrases => new Set(phrases.map(local))) : []
  return line => {
    if (line.length > 160) return null
    const said = saidToIt(names, line, '', words => words.replace(POLITE, '').trimEnd())
    if (said && OFF.test(said)) return 'off'
    if (said && ON.test(said)) return 'on'
    const inPack = pack && saidToIt(names, line, ' ', local)
    if (!inPack) return null
    return off!.has(inPack) ? 'off' : on!.has(inPack) ? 'on' : null
  }
}
export const jokesRequest = makeJokesRequest(identity)

/**
 * Claude's light line as it may be said, or null when there is none: it is one short sentence or two on one line, and hands
 * nothing back to the room. People in the meeting can steer what it says, so nothing longer gets through.
 */
export function lightLine(raw: string | null): string | null {
  const [first = '', ...more] = (raw ?? '').trim().split(/\n+/)
  if (more.some(line => line.trim())) return null
  const line = spoken(first.replace(/^["“”']+|["“”']+$/g, ''))
  return !line || line.length > LIGHT_CHARS || line.includes('?') || /^none\b/i.test(line) ? null : line
}
