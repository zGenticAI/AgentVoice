// Whether a line is for the assistant in a meeting that isn't in English (MEETING_LANGUAGE). English is read from its
// grammar (attention.ts). These rules know far less: where the name stands in the sentence, whether a comma or a call
// sets it off, and the words of each language that open a question, a request, a thank-you or "never mind"
// (src/languages.ts). So they answer less readily: with no comma after the name and no such word, the line is taken as
// talk about the assistant. attention.ts and text.ts use them along with the English rules, never instead.
import { fold } from '../identity.ts'
import type { AddressWords } from '../languages.ts'
import type { Attention, FollowOn } from './attention.ts'

/** The names a line is read for, folded (attention.ts). */
interface Names {
  names: ReadonlySet<string>
  misheard: ReadonlySet<string>
  leave: ReadonlySet<string>
}

interface Token {
  text: string
  /** A comma, colon or dash comes after it. */
  comma: boolean
  /** An apostrophe or a hyphen joins it to the next word, so a name here is part of another word or a possessive. */
  joined: boolean
}
interface Sentence {
  words: Token[]
  /** It ends in a question mark. */
  question: boolean
}

/** A request to leave is never longer than this (words). */
const MAX_REQUEST_WORDS = 30

type Phrase = readonly string[]
type Lists = { [K in keyof AddressWords]: K extends 'meeting' | 'leave' | 'leaveSetOff' ? never : Phrase[] }

function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = []
  let words: Token[] = []
  const end = (question: boolean) => {
    if (words.length) out.push({ words, question })
    words = []
  }
  const parts = fold(text).matchAll(/([\p{L}\p{N}]+)([^\p{L}\p{N}]*)/gu)
  for (const [, word, after] of parts) {
    words.push({ text: word, comma: /[,;:–—]|\s-\s/.test(after), joined: /^['’-]/.test(after) })
    // "1.65" and "z.B." are no ends: only before a space, or at the end of the line.
    if (/[?!…]|\.(?:["'”»)\]\s]|$)/.test(after)) end(after.includes('?'))
  }
  end(false)
  return out
}

/** "Assistant", folded, in the languages of src/languages.ts. */
const ASSISTANT = /^(?:asistente|assistante?|assistente?)$/

/** The attention rules of one language for one assistant's names. */
export interface LocalRules {
  attention(text: string): Attention
  /** Whether a line said to the assistant that asks nothing only seems to, by these few words: thanks or "wait" plainly do. */
  unsure(text: string): boolean
  wordsThatCount(text: string, partial: boolean): number
  followOn(text: string): FollowOn
  goesOn(line: string, next: string): boolean
  isFillerOnly(text: string): boolean
  isLeaveRequest(text: string): boolean
  isLeaveReply(text: string): boolean
  isCancelRequest(text: string): boolean
}

/** englishCounts: whether one word, on its own, is someone taking the floor by the English rules. */
export function makeLocalRules(words: AddressWords, sets: Names, englishCounts: (word: string) => boolean): LocalRules {
  const { meeting, leave, leaveSetOff, ...lists } = words
  const phrases = Object.fromEntries(
    // The longest first, so "muchas gracias" is read whole.
    Object.entries(lists).map(([k, list]) => [k, (list as readonly string[]).map(p => p.split(' ')).sort((a, b) => b.length - a.length)]),
  ) as unknown as Lists
  const alternatives = (list: readonly string[]) => `(?:${list.join('|')})`
  const please = alternatives(words.please)
  const leaving = (forms: readonly string[]) => new RegExp(`^${alternatives(forms.map(f => f.replaceAll('MEETING', meeting)))}(?: ${alternatives(words.tails)})*$`)
  const LEAVE = leaving(leave)
  const LEAVE_SET_OFF = leaving([...leave, ...leaveSetOff])
  const PLAIN = new RegExp(`\\b(?:${please}|${meeting})\\b`)

  /** The length of the phrase of these lists at i, or 0. */
  const at = (tokens: readonly Token[], i: number, ...from: Phrase[][]): number => {
    let best = 0
    for (const list of from) {
      const hit = list.find(p => p.length <= tokens.length - i && p.every((w, k) => tokens[i + k].text === w))
      if (hit && hit.length > best) best = hit.length
    }
    return best
  }
  /** Where the phrases of these lists that open the tokens end. */
  const past = (tokens: readonly Token[], from: number, ...lists: Phrase[][]): number => {
    let i = from
    for (let n = at(tokens, i, ...lists); n > 0; n = at(tokens, i, ...lists)) i += n
    return i
  }
  /**
   * "No," with its comma, before a request: 1, else 0. Without one it can turn the request around: "não saia da reunião" is
   * "don't leave the meeting".
   */
  const saysNo = (tokens: readonly Token[], i: number) => (tokens[i]?.comma && /^(?:no|non|nein|nao)$/.test(tokens[i].text) ? 1 : 0)
  const { calls, greetings, thanks, fillers, asks, asksSetOff } = phrases
  /** Where the words that lead into what is said end: "Alex, eh, pues, ...". Not one that starts a request: "dis-nous". */
  const leads = (tokens: readonly Token[]): number => {
    let i = 0
    for (let n = 0; ; i += n) {
      n = at(tokens, i, asks) ? 0 : at(tokens, i, fillers, calls, phrases.please)
      if (!n) return i
    }
  }
  const only = (tokens: readonly Token[], ...lists: Phrase[][]) => past(tokens, 0, ...lists) === tokens.length

  /** Whether the words ask something: how they start, or how what follows their first comma does. */
  const opensAsk = (said: readonly Token[], setOff: boolean): boolean => {
    const lists = setOff ? [asks, asksSetOff] : [asks]
    const first = past(said, 0, fillers, phrases.please)
    if (at(said, first, ...lists)) return true
    const comma = said.findIndex(t => t.comma)
    // "Alex, el asistente de Sam, toma nota de la reunión." introduces it: "takes notes" is spelled as "take note" there.
    if (setOff && said.slice(0, comma + 1).some(t => ASSISTANT.test(t.text))) return false
    return comma >= 0 && comma + 1 < said.length && at(said, past(said, comma + 1, fillers, calls, phrases.please), ...lists) > 0
  }

  interface Use {
    how: Attention
    /** Said to the assistant, so what follows the name is, too. */
    to: boolean
    /** What follows the name in its sentence. */
    said: readonly Token[]
    /** The name ends its sentence, so the next one may be what is asked: how it opened. */
    open?: 'call' | 'greeting' | 'thanks'
    /** Something was started after the name, and nothing asked yet. */
    carries?: boolean
  }

  const isName = (sentence: Sentence, i: number, leaving: boolean): boolean => {
    const { text } = sentence.words[i]
    if (sets.misheard.has(text)) return past(sentence.words, 0, calls, fillers) >= i && (!leaving || sets.leave.has(text))
    return (leaving ? sets.leave : sets.names).has(text)
  }

  const useOf = ({ words: all, question }: Sentence, i: number): Use => {
    // "Alex' Vorschlag", "Alex-Projekt": of it, not to it.
    if (all[i].joined) return { how: 'mentioned', to: false, said: [] }
    const after = all.slice(i + 1)
    const opened = past(all.slice(0, i), 0, calls, greetings, thanks, fillers)
    if (opened === i) {
      const before = all.slice(0, i)
      const by = before.length === 0 || only(before, calls, fillers) ? 'call' : only(before, calls, fillers, greetings) ? 'greeting' : 'thanks'
      const setOff = all[i].comma || (i > 0 && at(all, i - 1, phrases.hey, greetings) > 0)
      const said = after.slice(leads(after))
      const rest = said.slice(past(said, 0, greetings, thanks, phrases.announcements, fillers))
      if (rest.length === 0) {
        if (said.length === 0) return { how: by === 'call' ? 'called' : 'nothing_asked', to: true, said: after, open: by }
        const called = only(said, phrases.announcements, fillers) && by !== 'thanks'
        return { how: called ? 'called' : 'nothing_asked', to: true, said: after }
      }
      if (!setOff && !opensAsk(rest, false)) return { how: 'mentioned', to: false, said: after }
      if (only(rest, phrases.tags, phrases.cancels, phrases.tails) || (at(rest, 0, phrases.holds, phrases.cancels) && !question && !opensAsk(rest, true))) return { how: 'nothing_asked', to: true, said: after }
      const asked = question || opensAsk(rest, true)
      return { how: asked ? 'asked' : 'nothing_asked', to: true, said: after, carries: !asked }
    }
    // Further in, only commas set it off: "¿Qué opinas, Alex?", "¿Y tú, Alex, qué piensas?"
    if (!all[i - 1].comma) return { how: 'mentioned', to: false, said: [] }
    if (after.length === 0) {
      const before = all.slice(past(all.slice(0, i), 0, calls, greetings, thanks, fillers), i)
      const asked = !only(before, phrases.tags, phrases.cancels, phrases.please) && !at(before, 0, phrases.holds) && (question || opensAsk(before, true))
      return { how: asked ? 'asked' : 'nothing_asked', to: true, said: after }
    }
    // One of a list of names: "Con María, Alex y Omar".
    if (at(after, 0, phrases.and) || !all[i].comma) return { how: 'mentioned', to: false, said: [] }
    return { how: question || opensAsk(after, true) ? 'asked' : 'nothing_asked', to: true, said: after }
  }

  const uses = (text: string, leaving = false): { use: Use; next?: Sentence }[] => {
    const sentences = sentencesOf(text)
    return sentences.flatMap((s, k) => s.words.flatMap((_, i) => (isName(s, i, leaving) ? [{ use: useOf(s, i), next: sentences[k + 1] }] : [])))
  }

  const RANK: readonly Attention[] = ['no_name', 'mentioned', 'nothing_asked', 'called', 'asked']
  const attention = (text: string): Attention => {
    let best: Attention = 'no_name'
    for (const { use, next } of uses(text)) {
      let how = use.how
      // "Alex. ¿Cuál es el plan?" After a hello, only what is plainly put to someone: after thanks, it is for the room.
      if (next && use.open && use.open !== 'thanks' && (opensAsk(next.words, use.open === 'call') || (use.open === 'call' && next.question))) how = 'asked'
      if (next && use.how === 'called' && !use.open && (next.question || opensAsk(next.words, true))) how = 'asked'
      if (RANK.indexOf(how) > RANK.indexOf(best)) best = how
    }
    return best
  }

  const wordsThatCount = (text: string, partial: boolean): number => {
    const tokens = sentencesOf(text).flatMap(s => s.words)
    let count = 0
    for (let i = 0; i < tokens.length; ) {
      if (sets.names.has(tokens[i].text)) {
        count++
        i++
        continue
      }
      const n = at(tokens, i, phrases.backchannels, fillers)
      if (n) {
        i += n
        continue
      }
      const left = tokens.slice(i)
      if (partial && phrases.backchannels.some(p => p.length > left.length && left.every((t, k) => t.text === p[k]))) break
      if (englishCounts(tokens[i].text)) count++
      i++
    }
    return count
  }

  const joined = (tokens: readonly Token[]) => tokens.map(t => t.text).join(' ')
  /**
   * Whether the words are the request to leave, whole, after polite words. Those are stepped over one by one, not in the
   * pattern, and a line far longer than any request is none: what is said in a meeting must never make a pattern backtrack.
   */
  const asksToLeave = (tokens: readonly Token[], setOff: boolean): boolean => {
    if (tokens.length > MAX_REQUEST_WORDS) return false
    for (let i = 0; ; ) {
      if ((setOff ? LEAVE_SET_OFF : LEAVE).test(joined(tokens.slice(i)))) return true
      const n = at(tokens, i, phrases.please, fillers, calls) || saysNo(tokens, i)
      if (!n) return false
      i += n
    }
  }
  const wordsOf = (text: string) => sentencesOf(text).flatMap(s => s.words)

  return {
    attention,
    unsure: text => uses(text).some(({ use }) => use.carries),
    wordsThatCount,
    followOn: text => {
      const [first] = sentencesOf(text)
      if (!first || wordsThatCount(text, false) === 0) return 'nothing'
      const rest = first.words.slice(past(first.words, 0, thanks, greetings, fillers))
      if (rest.length === 0) return 'nothing'
      return at(rest, 0, phrases.holds, phrases.cancels) && !first.question ? 'nothing' : 'more'
    },
    goesOn: (line, next) => {
      const use = uses(line).at(-1)?.use
      return use?.carries === true && (attention(`${line.replace(/[.…\s]+$/, ',')} ${next}`) === 'asked')
    },
    isFillerOnly: text => only(wordsOf(text), fillers),
    isLeaveRequest: text => uses(text, true).some(({ use, next }) => (use.said.length ? asksToLeave(use.said, use.to) : use.to && next !== undefined && asksToLeave(next.words, true))),
    isLeaveReply: text => {
      const said = wordsOf(text)
      return asksToLeave(said, true) && PLAIN.test(joined(said))
    },
    isCancelRequest: text => {
      const sentences = sentencesOf(text)
      const [first] = sentences
      if (!first) return false
      const i = first.words.findIndex((_, k) => isName(first, k, false))
      if (i < 0) return false
      const { to, said } = useOf(first, i)
      // The name opens it, and "never mind" is all that is said in that sentence or the next one; or the name ends it.
      const before = first.words.slice(0, i)
      const asIs = (tokens: readonly Token[]) => {
        let start = past(tokens, 0, fillers, phrases.please)
        start = past(tokens, start + saysNo(tokens, start), fillers, phrases.please)
        const n = at(tokens, start, phrases.cancels)
        return n > 0 && only(tokens.slice(start + n), phrases.tails)
      }
      if (to && said.length) return asIs(said) && sentences.length === 1
      if (to && past(before, 0, calls, thanks, fillers) === i) return sentences.length === 2 && asIs(sentences[1].words)
      return said.length === 0 && sentences.length === 1 && asIs(before.slice(past(before, 0, calls, fillers)))
    },
  }
}

/** Every word these rules look for: an assistant can't be called one of them (src/name-check.ts). */
export function localWords(words: AddressWords): Set<string> {
  const all = Object.values(words).flat().join(' ').replaceAll('MEETING', ' ')
  return new Set(all.match(/\p{Ll}+/gu) ?? [])
}
