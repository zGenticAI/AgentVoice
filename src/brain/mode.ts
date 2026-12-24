// "Alex, stay quiet", "Alex, answer in the chat" and "Alex, you can talk again": how the meeting wants the assistant's
// answers from then on. A closed list of phrases, said to it by name as the whole request, as "never mind" is
// (cancelRequest in text.ts). So a question that only holds such words ("Alex, can you answer that in the chat?", "Alex,
// why were you quiet?") stays a question, and "Alex, be quiet" alone stops it once, as before. The session looks for these
// after the leave request and before "never mind", and never changes how any other line is read.
import { type AgentName, fold, identity } from '../identity.ts'
import { type LanguagePack, PACK } from '../languages.ts'

/** How the assistant answers: aloud, in the meeting chat, or not at all until the meeting says so. */
export type Mode = 'aloud' | 'chat' | 'quiet'

/** A line far longer than any such request is none (characters). */
const MAX_REQUEST = 400

const SOUNDS = /^(?:u+h*m+|u+h+|e+r+m*|h+m+|a+h+)$/

// Before the request: polite words, and "can you". Read as often as they come.
const LEAD = new RegExp(
  '^(?:please|ok|okay|hey|hi|so|well|no|right|alright|wait|thanks|thank you|sorry|actually|oh|now|yes|yeah|just|for now|from now on|' +
    '(?:can|could|would|will) you|you (?:can|could|should|may)(?= (?:just |please )*(?:stay|keep|remain|be |go |answer|reply|respond|post|write|type|put))|' +
    "(?:i|we) (?:need|want) you to|(?:i|we)d like you to)(?: , | |$)",
)
const TAIL = '(?: ,)?(?: (?:please|now|then|thanks|thank you|again|actually|ok|okay|for now|from now on|from here on|for (?:the|this) (?:meeting|call)|instead))*'
// How long for: any words may follow, but not "until we ask you", which is what the assistant does anyway.
const WHILE = '(?: ,)? (?:for (?:a|an|the|this|now|\\w+ (?:second|minute|hour))|until|till|while|during|as long as|through)\\b.*'
const ASKS_FIRST = /\b(?:unless|until|till|except|but)\b.*\b(?:ask|asks|asked|call|calls|called|need|needs|name|question|questions|spoken to|speak to|talk to)\b/

const QUIET = [
  '(?:stay|keep|remain) (?:quiet|silent|muted|on mute)', 'go (?:quiet|silent|on mute)', 'mute(?: yourself)?',
  '(?:do not|dont) (?:talk|speak|say anything|answer anything|answer any questions|answer questions)(?: any ?more)?', 'be (?:quiet|silent)',
]
// It says how long, or it stops what the assistant says now and no more: "Alex, be quiet" is "Alex, stop".
const NEEDS_LENGTH = /^be (?:quiet|silent)$/
const LENGTH = /^(?: ,)?(?: (?:please|now|then|ok|okay))*(?: (?:for now|from now on|from here on|any ?more|for (?:a|an|the|this|\w+ (?:second|minute|hour))\b.*|until\b.*|till\b.*|while\b.*|during\b.*|unless\b.*))/

const CHAT = [
  '(?:only |just )?(?:answer|reply|respond)(?: (?:us|me|everyone|questions|everything))?(?: only| just)? (?:in|on|through|via|by|using) (?:the |this )?(?:meeting )?chat(?: only)?',
  '(?:only |just )?(?:post|write|type|put|keep|give)(?: us| me)? (?:your|the|all your|all the) (?:answers|replies|responses)(?: only)? (?:in|into|to|on) (?:the |this )?(?:meeting )?chat(?: only)?',
  '(?:only |just )?use (?:the |this )?(?:meeting )?chat(?: only)?', 'chat only',
]
const ALOUD = [
  '(?:you can |you may |feel free to |its ok to |its fine to )?(?:start )?(?:talk|speak|talking|speaking|answer|answering|reply)(?: (?:to us|us|questions|out loud|aloud|by voice))?(?: again| now| out loud| aloud| by voice)+',
  '(?:you can|you may|feel free to) (?:talk|speak)', 'unmute(?: yourself)?', '(?:come off|go off|get off) mute',
  '(?:answer|reply|respond|speak|talk)(?: us| questions)? (?:out loud|aloud|by voice)', 'you (?:do not|dont) (?:have|need) to (?:be|stay|keep) (?:quiet|silent)(?: any ?more)?',
]
const oneOf = (phrases: readonly string[]) => new RegExp(`^(?:${phrases.join('|')})(?= |$)`)
const ENGLISH: readonly (readonly [Mode, RegExp])[] = [['quiet', oneOf(QUIET)], ['chat', oneOf(CHAT)], ['aloud', oneOf(ALOUD)]]
const TAIL_ONLY = new RegExp(`^${TAIL}$`)
const TAIL_THEN_REMARK = new RegExp(`^${TAIL} , `)
const HOW_LONG = new RegExp(`^${TAIL}${WHILE}$`)

/** One sentence as it is matched: folded words, " , " for a comma, colon or dash, without sounds such as "um". */
interface Sentence {
  text: string
  question: boolean
}

/** apostrophe: what one becomes: nothing in English ("dont"), a space in the lists of the other languages ("s il te plait"). */
function sentencesOf(line: string, apostrophe: '' | ' '): Sentence[] {
  const out: Sentence[] = []
  for (const [, words, end] of fold(line).matchAll(/([^.!?…]+)([.!?…]*)/gu)) {
    const text = words
      .replace(/['’]/g, apostrophe)
      .replace(/[,;:–—]|\s-\s/g, ' , ')
      .replace(/[^\p{L}\p{N},]+/gu, ' ')
      .split(' ')
      .filter(w => w && !SOUNDS.test(w))
      .join(' ')
      .replace(/(?:, )+,/g, ',')
      .replace(/^,\s*|\s*,$/g, '')
    if (text) out.push({ text, question: end.includes('?') })
  }
  return out
}

/** Reads a line as such a request, given how the assistant answers now: what it asks for, or null. */
export type ModeRules = (line: string, now: Mode) => Mode | null

/** The rules for these names. Pure, as makeNameRules is. */
export function makeModeRules(agent: AgentName, pack: LanguagePack | null = PACK): ModeRules {
  const names = [agent.name, ...agent.variants].map(fold)
  const misheard = agent.misheard.map(fold)
  /** What follows the name a sentence opens with, after any polite words: null when it doesn't. setOff: after a comma. */
  const afterName = (text: string): { said: string; setOff: boolean } | null => {
    for (let rest = text; ; ) {
      const word = /^[\p{L}\p{N}]+/u.exec(rest)?.[0] ?? ''
      const after = rest.slice(word.length)
      if (names.includes(word) || (rest === text && misheard.includes(word))) return { said: after.replace(/^[ ,]+/, ''), setOff: after === '' || after.startsWith(' ,') }
      const lead = LEAD.exec(rest) ?? pack?.words.hey.concat(pack.words.calls, pack.words.please).map(p => new RegExp(`^${p}(?: , | |$)`).exec(rest)).find(Boolean)
      if (!lead) return null
      rest = rest.slice(lead[0].length)
    }
  }
  const withoutLeads = (said: string): string => {
    let rest = said
    for (let lead = LEAD.exec(rest); lead; lead = LEAD.exec(rest)) rest = rest.slice(lead[0].length)
    return rest
  }

  const inEnglish = (said: string, now: Mode): { mode: Mode; remark: boolean } | null => {
    // "You can talk again" as it stands: "you can" is part of it.
    for (const start of new Set([said, withoutLeads(said)])) {
      for (const [mode, phrase] of ENGLISH) {
        if (mode === 'aloud' && now === 'aloud') continue
        const found = phrase.exec(start)?.[0]
        if (!found) continue
        const rest = start.slice(found.length)
        if (mode === 'quiet' && (ASKS_FIRST.test(rest) || (NEEDS_LENGTH.test(found) && !LENGTH.test(rest)))) continue
        if (TAIL_ONLY.test(rest) || (mode === 'quiet' && HOW_LONG.test(rest))) return { mode, remark: false }
        if (NEEDS_LENGTH.test(found) || TAIL_THEN_REMARK.test(rest)) return { mode, remark: !NEEDS_LENGTH.test(found) }
      }
    }
    return null
  }

  const local = (said: string, now: Mode): Mode | null => {
    if (!pack) return null
    const { quiet, inChat, aloud, please, tails, calls } = pack.words
    const step = (text: string, lists: readonly string[], end: string) =>
      lists.filter(p => text === p || text.startsWith(`${p}${end}`)).sort((a, b) => b.length - a.length)[0]
    // As it stands first, then without the words that lead into it: "du" is one, and opens "du darfst wieder sprechen".
    for (let rest = said, lead: string | undefined; ; rest = rest.slice(lead.length).replace(/^[ ,]+/, '')) {
      for (const [mode, phrases] of [['quiet', quiet], ['chat', inChat], ['aloud', aloud]] as const) {
        if (mode === 'aloud' && now === 'aloud') continue
        const found = step(rest, phrases, ' ')
        if (!found) continue
        let after = rest.slice(found.length).replace(/^[ ,]+/, '')
        for (let tail = step(after, tails, ' '); tail; tail = step(after, tails, ' ')) after = after.slice(tail.length).replace(/^[ ,]+/, '')
        if (!after) return mode
      }
      lead = step(rest, [...please, ...calls], ' ')
      if (!lead) return null
    }
  }

  const read = (sentences: readonly Sentence[], now: Mode, english: boolean): Mode | null => {
    for (let i = 0; i < sentences.length; i++) {
      const called = afterName(sentences[i].text)
      // "Alex. Stay quiet." The name alone, then the request.
      const at = called && !called.said ? i + 1 : i
      let said = called ? (called.said || sentences[at]?.text) : undefined
      let setOff = called ? called.setOff || at > i : false
      // "Stay quiet, Alex."
      const last = / ,? ?([\p{L}\p{N}]+)$/u.exec(sentences[i].text)
      if (!called && last && names.includes(last[1])) {
        said = sentences[i].text.slice(0, last.index)
        setOff = true
      }
      if (!said) continue
      const more = sentences.slice(at + 1)
      const mode = english ? null : setOff && local(said, now)
      const found = english ? inEnglish(said, now) : mode && { mode, remark: false }
      if (!found) continue
      // A question with it is what they want answered: "Alex, answer in the chat: what's the timeline?" After "stay
      // quiet", it is for the room.
      const asks = (found.remark && sentences[at].question) || more.some(s => s.question)
      if (asks && found.mode !== 'quiet') return null
      return found.mode
    }
    return null
  }

  return (line, now) => {
    if (line.length > MAX_REQUEST) return null
    return read(sentencesOf(line, ''), now, true) ?? (pack && read(sentencesOf(line, ' '), now, false))
  }
}

const RULES = makeModeRules(identity)

/** How the line asks the assistant to answer from now on, or null when it asks no such thing. */
export const modeRequest: ModeRules = (line, now) => RULES(line, now)
