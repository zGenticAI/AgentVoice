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
    "(?:i|we) (?:need|want) you to|(?:i|we)(?:d| would) like you to)(?: , | |$)",
)
const TAIL = '(?: ,)?(?: (?:please|now|then|thanks|thank you|again|actually|ok|okay|for now|from now on|from here on|for (?:the|this) (?:meeting|call)|instead|and (?:just )?listen))*'
// How long for: any words may follow, but not "until we ask you", which is what the assistant does anyway
// (views of its own, with SHARE_VIEWS, stop at that: views.ts).
const FOR_LONG = 'for (?:a|an|the|this|now|\\w+ (?:seconds?|minutes?|hours?))|the (?:rest|whole|entire)|until|till|while|during|as long as|through'
const WHILE = `(?: ,)? (?:${FOR_LONG})\\b.*`
// The same for answers in the chat, where "for the ..." can also say which answer: "for the question about the budget".
const WHILE_CHAT = '(?: ,)? (?:for (?:the (?:rest|remainder)|this (?:part|bit|meeting|call|session)|\\w+ (?:minutes?|hours?))|until|till|while|during|as long as)\\b.*'
const ASKS_FIRST =
  /\b(?:unless|until|till|except|but)\b.*\b(?:asks?|(?:you are|youre|unless|until|till|get|gets|being|been) (?:asked|called|needed|addressed|spoken to)|(?:calls?|needs?|wants?|address(?:es)?|says?|(?:speaks?|talks?) to) (?:on )?(?:you|your|your name)\b(?! can| may))\b|\b(?:unless|except|but)\b.*\bquestions?\b/

const QUIET = [
  '(?:stay|keep|remain) (?:quiet|silent|muted|on mute)', 'go (?:quiet|silent|on mute)', 'mute(?: yourself)?',
  '(?:do not|dont) (?:talk|speak|say anything|answer anything|answer any questions|answer questions)(?: any ?more)?', 'be (?:quiet|silent)',
]
// It says how long, or it stops what the assistant says now and no more: "Alex, be quiet" is "Alex, stop".
const NEEDS_LENGTH = /^be (?:quiet|silent)$/
// "For a second" is no length: it is not to stay quiet for good.
const LENGTH = /^(?: ,)?(?: (?:please|now|then|ok|okay))*(?: (?:for now|from now on|from here on|any ?more|for (?!(?:a|one|just a) (?:second|sec|moment|minute|bit)\b)(?:a|an|the|this|\w+ (?:seconds?|minutes?|hours?))\b.*|until\b.*|till\b.*|while\b.*|during\b.*|unless\b.*))/

const CHAT = [
  '(?:only |just )?(?:answer|reply|respond)(?: (?:us|me|everyone|questions|everything))?(?: only| just)? (?:in|on|through|via|by|using) (?:the |this )?(?:meeting )?chat(?: only)?',
  '(?:only |just )?(?:post|write|type|put|keep|give)(?: us| me)? (?:your|the|all your|all the) (?:answers|replies|responses)(?: only)? (?:in|into|to|on) (?:the |this )?(?:meeting )?chat(?: only)?',
  '(?:only |just )?use (?:the |this )?(?:meeting )?chat(?: only)?', 'chat only',
]
const ALOUD = [
  '(?:you can |you may |youre allowed to |you are allowed to |feel free to |its ok to |its fine to )?(?:now )?(?:start )?(?:talk|speak|talking|speaking|answer|answering|reply)(?: (?:to us|us|questions|out loud|aloud|by voice))?(?: again| now| out loud| aloud| by voice)+',
  '(?:you can|you may|youre allowed to|you are allowed to|feel free to) (?:now )?(?:talk|speak)', '(?:you can |you may )?(?:now )?unmute(?: yourself)?', '(?:you can |you may )?(?:come off|go off|get off) mute',
  '(?:answer|reply|respond|speak|talk)(?: us| questions)? (?:out loud|aloud|by voice)', 'you (?:do not|dont) (?:have|need) to (?:be|stay|keep) (?:quiet|silent)(?: any ?more)?',
  '(?:you can |you may )?stop (?:being|staying|keeping) (?:quiet|silent)', '(?:you can |you may )?stop (?:answering|replying|writing|using)(?: in| to)? (?:the |this )?chat', '(?:there is |theres )?no (?:need|reason) to (?:be|stay|keep) (?:quiet|silent)(?: any ?more)?',
]
// While it is quiet, "can you speak?" asks for it too. While it answers in the chat, "answer again" asks for the answer.
const ALOUD_WHEN_QUIET = ['(?:you can |you may )?(?:now )?(?:talk|speak|answer|reply)']
const ANSWER_AGAIN = /^(?!.*\bstop\b).*\b(?:answer|answering|reply)\b(?!.*\b(?:out loud|aloud|by voice)\b)/
// Without the name, "please keep quiet" and "put your answers in the chat" are as likely meant for the room, and so is "you
// can speak". Only what fits nobody else counts: to talk again.
const AGAIN = /\b(?:again|out loud|aloud|by voice)\b|volver a|vuelve a|otra vez|de nuevo|en voz alta|reparl|nouveau|voix haute|wieder|laut|voltar a|volt[ea] a|novamente|em voz alta|tornare a|torn[ai] a|ad alta voce/
// Said to whom, after the request: one word, or everyone.
const TO_SOMEONE = /^(?:(?:please )?\S+|(?:everyone|everybody|all|guys|folks)\b.*|\S+ please)$/
// After these, the next sentence is as likely for the room: "Thanks, Alex. Please stay on mute while Priya presents."
const GREETS = /^(?:.* )?(?:thanks|thank you|hi|hello|welcome|bye|goodbye|gracias|hola|merci|salut|bonjour|danke|hallo|obrigado|obrigada|ola|oi|grazie|ciao)\b/
const GREETING = /^(?:(?:thanks|thank you|thank|hi|hello|welcome|back|again|so much|very much|a lot|gracias|hola|merci|salut|bonjour|danke|hallo|obrigado|obrigada|ola|oi|grazie|ciao)(?: ,)?(?: |$))+$/
// What is said with the request and wants an answer, with or without a question mark.
const ASKS = /^(?:(?:and|so|now|then|please|ok|okay) )*(?:what|whats|when|whens|where|wheres|who|whos|why|how|hows|which|is|are|do(?! not)|does|did|can|could|will|would|should|tell|explain|give|show)\b/
const oneOf = (phrases: readonly string[]) => new RegExp(`^(?:${phrases.join('|')})(?= |$)`)
const ENGLISH: readonly (readonly [Mode, RegExp])[] = [['quiet', oneOf(QUIET)], ['chat', oneOf(CHAT)], ['aloud', oneOf(ALOUD)]]
const UNMUTES = oneOf(ALOUD_WHEN_QUIET)
const THEN_CHAT = new RegExp(`^(?: ,)?(?: (?:and|but|just|only|please|instead|now))*(?: ,)? (${CHAT.join('|')})(?= |$)`)
const TAIL_ONLY = new RegExp(`^${TAIL}$`)
const TAIL_THEN_REMARK = new RegExp(`^${TAIL} , `)
const HOW_LONG = new RegExp(`^${TAIL}${WHILE}$`)
const HOW_LONG_CHAT = new RegExp(`^${TAIL}${WHILE_CHAT}$`)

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

/** What a line asks for. asks: it also asks something to be answered then ("you can talk again. What's the timeline?"). */
export interface ModeRequest {
  mode: Mode
  asks: boolean
}
/**
 * Whether the line has the name: 'named', it must; 'called', it was called a moment ago ("Alex?" ... "Stay quiet."), so
 * the line needn't; 'nameless', the line may be for it (a reply to its question), so only a request to talk again counts.
 */
export type Said = 'named' | 'called' | 'nameless'
/** Reads a line as such a request, given how the assistant answers now: what it asks for, or null. */
export type ModeRules = (line: string, now: Mode, said?: Said) => ModeRequest | null
/** How a phrase was found. remark: what is said with it, after a comma. */
interface Found {
  mode: Mode
  remark: string
}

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

  /** after: the request is a sentence after the name, so a word that says who it is for makes it someone else's ("Alex. Please mute, Bob."). */
  const inEnglish = (said: string, now: Mode, how: Said, after: boolean): Found | null => {
    // "You can talk again" as it stands: "you can" is part of it.
    for (const start of new Set([said, withoutLeads(said)])) {
      for (const [mode, phrase] of ENGLISH) {
        if (mode === 'aloud' && now === 'aloud') continue
        const found = phrase.exec(start)?.[0] ?? (mode === 'aloud' && now === 'quiet' ? UNMUTES.exec(start)?.[0] : undefined)
        if (!found) continue
        if (mode === 'aloud' && now === 'chat' && ANSWER_AGAIN.test(found)) continue
        if (how === 'nameless' && !(mode === 'aloud' && AGAIN.test(found))) continue
        const rest = start.slice(found.length)
        // "Stay quiet, just answer in the chat."
        const chat = mode === 'quiet' ? THEN_CHAT.exec(rest) : null
        if (chat && TAIL_ONLY.test(rest.slice(chat[0].length))) return { mode: 'chat', remark: '' }
        if (mode === 'quiet' && (ASKS_FIRST.test(rest) || (NEEDS_LENGTH.test(found) && !LENGTH.test(rest)))) continue
        if (TAIL_ONLY.test(rest) || (mode === 'quiet' && HOW_LONG.test(rest)) ) return { mode, remark: '' }
        // "Answer in the chat while we talk: what's the timeline?"
        if (mode === 'chat' && HOW_LONG_CHAT.test(rest)) return { mode, remark: rest.split(' , ').slice(1).find(part => ASKS.test(part)) ?? '' }
        const remark = TAIL_THEN_REMARK.exec(rest)
        if (how !== 'named' && remark) continue
        if (after && remark && TO_SOMEONE.test(rest.slice(remark[0].length))) continue
        if (NEEDS_LENGTH.test(found)) return { mode, remark: '' }
        if (remark) return { mode, remark: rest.slice(remark[0].length) }
      }
    }
    return null
  }

  const local = (said: string, now: Mode, how: Said, question: boolean): Found | null => {
    if (!pack) return null
    const { quiet, inChat, aloud, please, tails, howLong, calls } = pack.words
    const step = (text: string, lists: readonly string[], end: string) =>
      lists.filter(p => text === p || text.startsWith(`${p}${end}`)).sort((a, b) => b.length - a.length)[0]
    // As it stands first, then without the words that lead into it: "du" is one, and opens "du darfst wieder sprechen".
    for (let rest = said, lead: string | undefined; ; rest = rest.slice(lead.length).replace(/^[ ,]+/, '')) {
      for (const [mode, phrases] of [['quiet', quiet], ['chat', inChat], ['aloud', aloud]] as const) {
        if (mode === 'aloud' && now === 'aloud') continue
        const found = step(rest, phrases, ' ')
        if (!found || (how === 'nameless' && !(mode === 'aloud' && AGAIN.test(found)))) continue
        let after = rest.slice(found.length)
        let comma = after.startsWith(' ,')
        for (let tail = step(after.replace(/^[ ,]+/, ''), [...tails, ...howLong], ' '); tail; tail = step(after.replace(/^[ ,]+/, ''), [...tails, ...howLong], ' ')) {
          after = after.replace(/^[ ,]+/, '').slice(tail.length)
          comma ||= after.startsWith(' ,')
        }
        if (!after) return { mode, remark: '' }
        // "Alex, puedes hablar, ¿cuál es el plazo?"
        if (mode === 'aloud' && how === 'named' && comma && (question || !TO_SOMEONE.test(after.replace(/^[ ,]+/, '')))) return { mode, remark: after }
      }
      lead = step(rest, [...please, ...calls], ' ')
      if (!lead) return null
    }
  }

  const read = (sentences: readonly Sentence[], now: Mode, english: boolean, how: Said): ModeRequest | null => {
    // Without the name, the line's first words are the request.
    for (let i = 0; i < (how === 'named' ? sentences.length : Math.min(1, sentences.length)); i++) {
      const last = / ,? ?([\p{L}\p{N}]+)$/u.exec(sentences[i].text)
      const ends = last !== null && names.includes(last[1])
      // "Welcome back, Alex." is its name alone too.
      const called = afterName(sentences[i].text) ?? (ends && GREETING.test(sentences[i].text.slice(0, last.index)) ? { said: '', setOff: true } : null)
      // "Alex. Stay quiet." The name alone, then the request.
      const at = called && !called.said ? i + 1 : i
      // "Thanks, Alex. You can talk again."
      const to: Said = at > i && GREETS.test(sentences[i].text) ? 'nameless' : how
      let said = called ? called.said || (at > i ? sentences[at]?.text : undefined) : how === 'named' ? undefined : sentences[i].text
      let setOff = called ? called.setOff || at > i : how !== 'named'
      // "Stay quiet, Alex."
      if (!called && last && ends) {
        said = sentences[i].text.slice(0, last.index)
        setOff = true
      }
      if (!said) continue
      const found = english ? inEnglish(said, now, to, at > i) : setOff ? local(said, now, to, sentences[at].question) : null
      if (!found) continue
      const more = sentences.slice(at + 1)
      if (english && found.mode === 'quiet' && more[0] && inEnglish(more[0].text, now, 'named', true)?.mode === 'chat') return { mode: 'chat', asks: false }
      // A question with it is what they want answered: "Alex, answer in the chat: what's the timeline?" After "stay
      // quiet", it is for the room.
      const asks = (found.remark !== '' && (sentences[at].question || (english && ASKS.test(found.remark)))) || more.some(s => s.question || (english && ASKS.test(s.text)))
      if (asks && found.mode === 'chat') return null
      return { mode: found.mode, asks: asks && found.mode === 'aloud' }
    }
    return null
  }

  return (line, now, how = 'named') => {
    if (line.length > MAX_REQUEST) return null
    return read(sentencesOf(line, ''), now, true, how) ?? (pack && read(sentencesOf(line, ' '), now, false, how))
  }
}

const RULES = makeModeRules(identity)

/** How the line asks the assistant to answer from now on, or null when it asks no such thing. */
export const modeRequest: ModeRules = (line, now, said) => RULES(line, now, said)
