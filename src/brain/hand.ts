// The words of the raised hand (RAISE_HAND; when it goes up and down is src/pipeline/hand.ts): a question put to the room, a line that
// says nobody knows, and what is said to the assistant about its hand ("Go ahead, Alex", "Not now, Alex"). In English
// only. Closed lists, as in mode.ts: a line they don't know changes nothing, and a question said to the assistant by
// name is answered as ever, hand or no hand.
import { type AgentName, fold, identity } from '../identity.ts'
import { questionToTheRoom } from './attention.ts'

/** A line far longer than any of these is none (characters). */
const MAX_LINE = 600

const SOUNDS = /^(?:u+h*m+|u+h+|e+r+m*|h+m+|a+h+)$/

/** A line in lower case without accents or apostrophes, cut at its commas and full stops, without sounds such as "um". */
function partsOf(line: string): string[] {
  return fold(line)
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}\s]+/u)
    .map(part => part.split(/\s+/).filter(w => w && !SOUNDS.test(w)).join(' '))
    .filter(Boolean)
}

// Each part of the line has to be one of these, and little more may follow it: "I'm not sure about that", but not "I'm not
// sure about the year, but it's the first of June" nor "Good question, it's the first of June", which answer it.
const HEDGE = '(?:oh|well|so|sorry|honestly|actually|yeah|yes|no|nope|nah|ok|okay|and|but|hey|right|really|exactly|either|me neither|to be honest|off the top of my head)'
const UNSURE = new RegExp(
  `^(?:${HEDGE} )*(?:${HEDGE}|(?:` +
    [
      '(?:(?:im|i am|were|we are|not|still|really|honestly) )*not (?:\\w+ )?(?:sure|certain)', '(?:(?:i|we) have |ive |weve )?(?:got )?no (?:idea|clue)',
      '(?:(?:i|we) )?(?:\\w+ )?(?:dont|do not|cant|cannot|can not) (?:\\w+ )?(?:know|remember|recall|say|tell)', '(?:i )?dont think (?:we|anyone|anybody) (?:knows?|do|does)', 'dunno', 'beats me', '(?:thats a )?good question',
      '(?:i|we) (?:forgot|forget)', 'ive forgotten', '(?:id|i would|wed|we would|i) (?:have|need) to (?:check|look|find out|ask)', '(?:let me|ill|i will|i can) (?:check|find out)',
      '(?:who|nobody|no one) knows', '(?:does )?(?:anyone|anybody)',
    ].join('|') +
    ')(?: (?!(?:but|think|maybe|probably|its|is|was|may|might|for)\\b)\\w+){0,5})$',
)

const ONLY_HEDGE = new RegExp(`^(?:${HEDGE} ?)+$`)

/** True when a line says only that whoever speaks doesn't know: "I'm not sure", "No idea", "Good question", "I'd have to check". */
export function doesNotKnow(line: string): boolean {
  if (line.length > MAX_LINE) return false
  const parts = partsOf(line)
  return parts.length > 0 && parts.every(part => UNSURE.test(part)) && !parts.every(part => ONLY_HEDGE.test(part))
}

/** True when a line puts a question to the room that somebody might know the answer to, and nothing more than "I'm not sure" follows it. */
export function roomQuestion(line: string): boolean {
  if (line.length > MAX_LINE) return false
  const after = questionToTheRoom(line)
  if (after === null || partsOf(line).some(part => SMALL_TALK.test(part))) return false
  return after === '' || doesNotKnow(after)
}

/**
 * What is said to the assistant about its raised hand: 'go', 'not_now', 'not_now_and' (that, and more, which may ask something
 * else of it), or null when it is anything else.
 */
export type HandReply = 'go' | 'not_now' | 'not_now_and' | null

// Questions about how the meeting goes, or about nothing in particular, that nobody's notes answer.
const SMALL_TALK = new RegExp(
  '^(?:(?:so|and|ok|okay|well|oh|sorry|but|hey) )*(?:' +
    [
      '(?:is|are|was) \\w+ (?:here|there|back|on|online|muted|on mute|joining|coming|on the call|in the call|recorded|being recorded|recording)(?: yet| now| already| today)?', 'wheres \\w+', 'where is \\w+',
      '(?:do )?you know(?: what i mean)?', 'whats going on', 'what is going on', 'where (?:were|are) we', 'is this thing (?:on|working)',
      '(?:are|were) we (?:all )?(?:done|good|ready|set|finished|here|live|recording|on time|over time|clear|agreed)', '(?:do|did) we (?:need|want|have time for) (?:a |another |some |more )*(?:break|time|minute|moment|coffee)', 'what was that', 'what is that', 'whats that', 'whats this', 'hows it going', 'how is it going', 'how are things', 'whats up', 'whats new',
      '(?:does|did) (?:that|this|it) (?:make sense|help|work|sound (?:ok|okay|good|right))', '(?:is|was) (?:that|this|it) (?:ok|okay|fine|clear|good|right|alright)', 'what do (?:we|people) think(?: .*)?',
      'why not', 'who said that', 'what else', 'what now', 'whats next', 'what is next', 'how come', 'what time is it',
    ].join('|') +
    ')$',
)

const LEADS = '(?:(?:please|yes|yeah|yep|yup|sure|ok|okay|oh|so|and|hey|hi|right|well|now|sorry|of course|absolutely|definitely|just|great|good|cool|perfect|nice|fine|alright|all right|excellent) )*'
const TAILS = '(?: (?:please|then|now|thanks|thank you|for us|with it|with that|on that|on this|there|first))*'
const MOMENT = '(?:sec|second|moment|minute|bit|while)'
const GO = [
  '(?:do )?(?:go ahead|go on|go for it)(?: and (?:tell us|share(?: it)?|say it|speak|answer(?: it| that)?))?', 'what is it', 'whats up', 'whats that',
  'what (?:do|have) you (?:have|got|know|found)(?: (?:to say|to add|in mind|for us))?', 'what(?: do)? you got', 'what you got',
  'what (?:did|do|would|were) you (?:want|like|going) to (?:say|add|tell us)',
  '(?:(?:do|did|i think|i see|looks like) )?you(?:ve)? (?:have|had|got|wanted)(?: got)? (?:something|anything|your hand up|a hand up|an answer|the answer|to (?:say|add) something)(?: to (?:say|add))?',
  '(?:i (?:can )?see )?your hand(?:s| is)?(?: is)? (?:up|raised)', 'i (?:can )?see your hand', '(?:youre|you are) up',
  '(?:(?:can|could|will|would) you )?(?:tell (?:us|me)|help (?:us|me)(?: out)?|answer (?:it|that)|share(?: it| that)?|say it|enlighten us)(?: (?:more|about it|what you (?:have|know)|what youve got))?',
  '(?:lets|let us) hear (?:it|you|that|from you|what you (?:have|know)|what youve got)', 'over to you', '(?:the )?floor is yours', 'your turn',
  'you can (?:go ahead|go|speak|talk|say it|tell us|answer(?: it| that)?)', '(?:we are|were|im|i am) (?:listening|all ears)', 'jump in', 'come in', 'speak up',
  'do you know(?: this| that| it| the answer)?', 'any idea', 'shoot', 'fire away', 'please do',
]
const GO_AHEAD = new RegExp(`^${LEADS}(?:${GO.join('|')})${TAILS}$`)
// Said beside the name alone, these make it an answer to the hand: "Yes, Alex.", and as a question "OK, Alex?" too. Not
// "Okay, Alex.", "Sorry, Alex", nor "And Alex?".
const CALL = /^(?:(?:yes|yeah|yep|yup|sure|please)(?: |$))*$/
const CALL_ASKED = /^(?:(?:yes|yeah|yep|yup|sure|please|ok|okay|hey|hi|oh|so)(?: |$))*$/
const ONLY_LEADS = new RegExp(`^${LEADS}$`)
/** Said about the hand by whoever saw it: neither an invitation nor a refusal. */
const POINTS_OUT = /^(?:i (?:think|see) )?(?:has|have|had|got|with) (?:its|his|her|their|the|a) hands? (?:up|raised)$|^(?:is )?raising (?:its|his|her|their|a) hand$/
// These refuse, whatever follows ("Not now, Alex, we're still on pricing").
const REFUSES = [
  `(?:maybe |perhaps )?not (?:now|yet|right now|today|needed|necessary|at the moment|just yet)`, `(?:maybe |perhaps )?later`, `(?:maybe |perhaps )?in a ${MOMENT}`, '(?:maybe |perhaps )?after (?:this|that)',
  '(?:(?:can|could|will|would) you (?:please )?|you can )?(?:put|take) (?:your|the|that) hand (?:back )?down', '(?:(?:can|could|will|would) you (?:please )?|you can )?lower (?:your|the|that) hand', 'hands? down', 'hold that thought',
  `(?:well|we will|ill|i will|lets) (?:come|get) (?:back )?to (?:you|that)(?: (?:next|later|soon|shortly|in a ${MOMENT}|after (?:this|that)))?`, 'let \\w+ finish', 'no need', 'no thanks', 'no thank you',
]
// These only when nothing else is said, and "go ahead" takes them back: "Wait, Alex, what's the date?" and "No, Alex, answer in the chat" are something else.
const DECLINES = [
  'hold on', 'hold up', 'hang on', 'wait', `(?:one|just a|just one|hold on a|hang on a|wait a|give (?:us|me) (?:a|one)) ${MOMENT}`, '(?:no )*(?:no|nope|nah)', '(?:we are|were|im|i am) (?:all )?(?:fine|good|ok|okay|set)',
  '(?:thats|its|that is|it is) (?:fine|ok|okay|alright|all right)', '(?:we|weve|ive|i) (?:have |got |have got )?(?:it|that|this|the answer)', 'leave it', 'never ?mind', 'skip it',
]
const POLITE = '(?:(?:please|sorry|ok|okay|oh|thanks|thank you|actually|well|yeah|just|no|hey) )*'
const POLITE_ONLY = new RegExp(`^${POLITE}$`)
const refusal = (phrases: readonly string[]) => new RegExp(`^${POLITE}(?:${phrases.join('|')})(?: (?:please|then|now|thanks|thank you|for now))*$`)
const NOT_NOW = refusal(REFUSES)
const DECLINED = refusal(DECLINES)

/** The rules for these names. Pure, as makeModeRules is. */
export function makeHandRules(agent: AgentName): (line: string) => HandReply {
  const names = [agent.name, ...agent.variants].map(fold)
  const name = `(?:${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '(?!)'})`
  const opens = new RegExp(`^${LEADS}${name}(?= |$)`)
  const ends = new RegExp(`(?:^| )${name}$`)
  // Said by whoever runs the meeting, about it: "Let's hear from Alex", "Over to Alex".
  const letUs = '(?:(?:lets|let us|shall we|can we) )?'
  const invites = new RegExp(`^${LEADS}(?:${letUs}hear (?:it )?(?:from )?${name}|${letUs}(?:hear|see) what ${name} (?:has|knows)(?: to say| to add| got| for us)?|over to ${name}|what (?:does ${name} have|has ${name} got)(?: to say| to add| for us)?)${TAILS}$`)

  /**
   * What a sentence says of the hand. go: go ahead; called: the name alone; no: not now; wait: "hold on", which "go ahead"
   * takes back; nothing: thanks and the like; other: anything else. more: it says something else as well.
   */
  const read = (sentence: string): { says: 'go' | 'called' | 'no' | 'wait' | 'nothing' | 'other'; named: boolean; more: boolean } => {
    const asks = sentence.includes('?')
    const call = asks ? CALL_ASKED : CALL
    const seen = { go: false, no: false, wait: false, more: false, about: false }
    let named = false
    let called = true
    for (const part of partsOf(sentence)) {
      if (invites.test(part)) {
        named = seen.go = true
        continue
      }
      const here = opens.test(part) ? 'opens' : ends.test(part) ? 'ends' : null
      const left = (here === 'opens' ? part.replace(opens, '') : here === 'ends' ? part.replace(ends, '') : part).trim()
      if (here) named = true
      const lead = here === 'opens' ? part.slice(0, part.length - left.length).trim().split(' ').slice(0, -1).join(' ') : ''
      if (!call.test(lead) || !call.test(left)) called = false
      const knows = /^(?:do )?you know$/.test(left)
      // "Do you know Alex?" asks about it; "Alex, do you know?" asks it.
      if (knows ? here !== 'ends' && asks : GO_AHEAD.test(left)) seen.go = true
      else if (NOT_NOW.test(left)) seen.no = true
      else if (DECLINED.test(left)) seen.wait = true
      else if (left && !ONLY_LEADS.test(`${left} `) && !POLITE_ONLY.test(`${left} `) && !POINTS_OUT.test(left) && !doesNotKnow(left)) {
        seen.more = true
        // "Later, Alex said ...": talk about it.
        if (here) seen.about = true
      }
    }
    const says = seen.about
      ? 'other'
      : seen.no
        ? 'no'
        : seen.go
          ? seen.more ? 'other' : 'go'
          : seen.wait
            ? 'wait'
            : seen.more
              ? 'other'
              : named && called
                ? 'called'
                : 'nothing'
    return { says, named, more: seen.more }
  }

  return line => {
    if (line.length > MAX_LINE) return null
    const said = line.split(/(?<=[.?!])\s+/).filter(sentence => partsOf(sentence).length).map(read)
    // The last sentence said to it by name counts, with what comes after it: "No idea. Go ahead, Alex."
    const at = said.findLastIndex(s => s.named && s.says !== 'nothing' && s.says !== 'other')
    if (at < 0) return null
    const after = said.slice(at + 1)
    const refuses = said[at].says === 'no' || said[at].says === 'wait' || after.some(s => s.says === 'no' || s.says === 'wait')
    // Something else follows: "Go ahead, Alex. Start the presentation." is for the rules that know what it asks.
    if (!refuses) return after.every(s => s.says === 'go' || s.says === 'nothing') ? 'go' : null
    const more = said.some(s => s.more || s.says === 'other')
    // "Wait, Alex, what's the date?" and "No, Alex, answer in the chat" are something else.
    if (more && said[at].says === 'wait') return null
    return more ? 'not_now_and' : 'not_now'
  }
}

const RULES = makeHandRules(identity)

/** What the line says to the assistant about its raised hand (see makeHandRules). */
export const handReply = (line: string): HandReply => RULES(line)

/** The most words of a subject that is shown, and characters. */
const TOPIC_WORDS = 6
const TOPIC_CHARS = 60
// Without the dots inside words, so that the chat makes no link of them.
const wordsIn = (text: string) => text.toWellFormed().match(/(?:\p{N}+[.,])*[\p{L}\p{N}]+(?:['’&-][\p{L}\p{N}]+)*/gu) ?? []
const SMALL = new Set(['the', 'a', 'an', 'of', 'for', 'on', 'in', 'to', 'and', 'our'])

/**
 * The subject the assistant says it has something on, which Claude picked: only when every word of it was in the
 * question. So the hand can't tell the meeting anything that the brief holds and the question didn't. '' otherwise.
 */
export function topicOf(raw: string, question: string): string {
  const topic = subjectOf(raw)
  const asked = new Set(wordsIn(question).map(fold))
  return wordsIn(topic).every(w => asked.has(fold(w)) || SMALL.has(fold(w))) ? topic : ''
}

/** A subject as it may be shown on the camera and in the chat: a few plain words, none of which the chat makes a link of. '' when it is none. */
export function subjectOf(raw: string): string {
  const words = wordsIn(raw.split('\n')[0])
  const subject = words.join(' ')
  if (words.length > TOPIC_WORDS || subject.length > TOPIC_CHARS || words.every(w => SMALL.has(fold(w)))) return ''
  return SMALL.has(fold(words[0]!)) ? subject.charAt(0).toLowerCase() + subject.slice(1) : subject
}
