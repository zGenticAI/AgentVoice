// Hellos and goodbyes said to the assistant ("Hi, Alex.", "Bye everyone, bye Alex."): it answers in a word or two, as anyone
// in the room would. Only a line that is nothing else counts, and only with its name in it, so that what is said to other
// people is left to them. The attention rules (attention.ts) come first and are the same as ever: this is asked only of a
// line they found nothing asked in.
import { type AgentName, fold, identity } from '../identity.ts'
import { type LanguagePack, PACK } from '../languages.ts'

/** thanks: thanks, praise or an OK, and nothing else. Alex says nothing to that. */
export type Courtesy = 'hello' | 'goodbye' | 'thanks'

/** Once it has answered one, how long before it answers another of the same kind (ms): five people say hello, and it says it once. */
export const COURTESY_GAP_MS = 120_000

const HELLO = [
  'hi', 'hello', 'hey', 'hiya', 'howdy', 'morning', 'good morning', 'good afternoon', 'good evening', 'welcome', 'welcome back', 'welcome aboard',
  'nice to meet you', 'good to meet you', 'great to meet you', 'pleased to meet you', 'nice to see you', 'good to see you', 'good to have you', 'great to have you',
]
const GOODBYE = [
  'bye', 'bye bye', 'goodbye', 'good bye', 'good night', 'see you', 'see ya', 'see you later', 'see you soon', 'see you tomorrow', 'see you next time', 'see you next week',
  'talk soon', 'talk later', 'talk to you later', 'talk to you soon', 'speak soon', 'take care', 'until next time', 'catch you later',
  ...['a good', 'a great', 'a nice', 'a lovely'].flatMap(a => ['one', 'day', 'evening', 'weekend', 'afternoon', 'rest of your day'].map(what => `have ${a} ${what}`)),
]
const THANKS = [
  'thanks', 'thank you', 'thanks a lot', 'thanks so much', 'thank you so much', 'thank you very much', 'many thanks', 'cheers', 'great', 'good', 'perfect', 'nice', 'awesome',
  'brilliant', 'excellent', 'lovely', 'cool', 'fantastic', 'ok', 'okay', 'alright', 'all right', 'right', 'yes', 'yeah', 'sure', 'got it', 'no worries', 'no problem', 'well done',
  'good job', 'great job', 'nice job', 'good work', 'great work', 'nice work', 'good answer', 'great answer', 'good question', 'great question', 'thats great', 'thats good',
  'thats helpful', 'very helpful', 'that helps', 'that was helpful', 'that was great', 'much appreciated', 'appreciate it', 'i appreciate it',
]
// Said with one, to whom or how: they change nothing.
const WITH = [
  'everyone', 'everybody', 'all', 'you all', 'yall', 'team', 'folks', 'guys', 'there', 'again', 'too', 'also', 'and', 'to you', 'to you too', 'you too', 'for now', 'now', 'then', 'for today',
  'today', 'so', 'well', 'oh', 'um', 'uh', 'ah', 'for that', 'for this', 'for your help', 'for the help',
]
// The same in the other languages, all in one list: only a line with a hello or a goodbye in its own language is read by it.
const WITH_LOCAL = [
  'a todos', 'todos', 'a todas', 'equipo', 'y', 'tambien', 'mucho gusto', 'encantado', 'encantada', 'a tous', 'a toutes', 'tout le monde', 'et', 'a toi', 'a vous', 'aussi', 'enchante', 'enchantee',
  'zusammen', 'alle', 'allerseits', 'an alle', 'und', 'dir', 'ihnen', 'auch', 'freut mich', 'pessoal', 'a todos voces', 'gente', 'e', 'tambem', 'prazer', 'a tutti', 'tutti', 'a te', 'a voi', 'anche', 'piacere',
]

interface Word {
  text: string
  /** Its first letter is a capital: after a hello, it can be someone's name. */
  capital: boolean
  /** It starts a sentence: after "Bye.", "Leave, Alex." is an order, not a name. */
  opens: boolean
}
function wordsOf(line: string, apostrophe: '' | ' '): Word[] {
  const said = line.replace(/['’]/g, apostrophe)
  return [...said.matchAll(/[\p{L}\p{N}]+/gu)].map(({ 0: word, index }) => ({
    text: fold(word),
    capital: /^\p{Lu}/u.test(word),
    opens: /[.!?;:]\s*$/.test(said.slice(Math.max(0, index - 3), index)),
  }))
}

/** How many of the words from at on make up the longest of these phrases there. */
function longest(words: readonly Word[], at: number, phrases: ReadonlySet<string>, most: number): number {
  for (let n = Math.min(most, words.length - at); n > 0; n--) if (phrases.has(words.slice(at, at + n).map(w => w.text).join(' '))) return n
  return 0
}

/** Longer than any line that is only a hello (characters). */
const MAX_COURTESY = 160
/** The most words a phrase in the lists has. */
const MOST = 7

/** The rule for these names. Pure, as makeModeRules is. */
export function makeCourtesy(agent: AgentName, pack: LanguagePack | null = PACK): (line: string) => Courtesy | null {
  const names = new Set([agent.name, ...agent.variants].map(fold))
  const lists = (hello: readonly string[], goodbye: readonly string[], rest: readonly string[]) => ({ hello: new Set(hello), goodbye: new Set(goodbye), rest: new Set(rest) })
  type Lists = ReturnType<typeof lists>
  const english = lists(HELLO, GOODBYE, [...THANKS, ...WITH])
  const local = pack && lists(pack.words.greetings, pack.words.goodbyes, [...pack.words.thanks, ...pack.words.calls, ...WITH_LOCAL])

  const read = (words: readonly Word[], by: Lists): Courtesy | null => {
    let named = false
    const found = new Set<Courtesy>()
    // Right after a hello, where a name may come.
    let greeted = false
    for (let at = 0; at < words.length; ) {
      if (names.has(words[at].text)) {
        named = true
        greeted = false
        at++
        continue
      }
      const [hello, goodbye, rest] = [by.hello, by.goodbye, by.rest].map(list => longest(words, at, list, MOST))
      const n = Math.max(hello, goodbye, rest)
      if (n) {
        // "Buenas noches", or "ciao", is both a hello and a goodbye: it is left unanswered, rather than answered wrongly.
        if (hello === n && goodbye !== n) found.add('hello')
        if (goodbye === n && hello !== n) found.add('goodbye')
        greeted = hello === n || goodbye === n
        at += n
      } else if (greeted && words[at].capital && !words[at].opens) {
        greeted = false
        at++
      } else return null
    }
    if (!named) return null
    return found.has('goodbye') ? 'goodbye' : found.has('hello') ? 'hello' : 'thanks'
  }

  return line => {
    // "Hi Alex. Sarah?" calls on Sarah.
    if (line.length > MAX_COURTESY || line.includes('?')) return null
    return read(wordsOf(line, ''), english) ?? (local && read(wordsOf(line, ' '), local))
  }
}

/** What the line is when it is only a hello, a goodbye or thanks, with the assistant's name in it. Null for anything else. */
export const courtesy = makeCourtesy(identity)
