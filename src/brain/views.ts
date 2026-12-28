// The words that go with a view the assistant offers unasked (SHARE_VIEWS; when it does is src/pipeline/listen.ts): asking it
// for none ("Alex, only speak when we ask"), allowing them again, and asking to hear the one its hand is up for ("What's
// your view, Alex?"). In English only. Closed lists, as in mode.ts: a line they don't know is read as ever.
import { type AgentName, fold, identity } from '../identity.ts'
import { saidToIt } from './humour.ts'

const [KEY, OFF_VALUE] = ['(?:shar(?:e|ing)[ _]|unasked )?(?:views?|opinions?)(?: (?:and|or) (?:views?|opinions?))?', '(?:off|no|none|never|0|false)']
const [MARK, GAP] = ['(?:[^\\p{L}\\p{N}\\n]|\\d+[.)])*', '[^\\p{L}\\p{N}\\n:=]*']
const NONE = '(?:(?:(?:give|share|offer|volunteer) )?no (?:unasked )?(?:views|opinions)|(?:do not|don[\'’]?t|never) (?:give|share|offer|volunteer)(?: any)?(?: unasked)? (?:views|opinions))'
const TAILS = '(?:please|by default|unasked|today|here|unless (?:we ask|asked)|(?:to|with|in front of) (?:the |our |any )?(?:customers?|clients?)|(?:in|for|during) (?:this|the) (?:meeting|call|one)|(?:in|for) this)(?![\\p{L}\\p{N}])'
// What a remark on the request opens with: "(customer meeting)", ", customers are on the call". Not "0.5M".
const REMARK = '["\'*_`]*\\s*(?:[(;:!]|[.,](?!\\d)|[-–—#](?=\\s))'
// What makes "off" a fact and no setting: "off by a third", "off the charts", "off-peak".
const NOT_A_FACT = '(?![\\p{L}\\p{N}]|-\\p{L}|\\s+(?:by|\\d|to an?|the (?:charts?|records?|marks?|scale|coast|back|table))(?![\\p{L}]))'
const VALUE = `${KEY}${GAP}(?:[:=]|(?:is|are)\\b)${GAP}`
/**
 * Whether what the owner wrote for the meeting turns its views off: a line of its own such as "Views: off", "Opinions: none" or
 * "Give no opinions in this meeting", with or without a remark after it ("Views: off (customer meeting)"). Not a line that reads as
 * a fact: "Views: 0 this week", "Views: off by a third", "No opinions on the vendor yet". In doubt it is off: that only keeps it silent.
 */
const OFF_BY_BRIEF = new RegExp(
  `^${MARK}(?:` +
    `(?:${VALUE}${OFF_VALUE}|${NONE}|only speak when (?:asked|spoken to))(?:[^\\p{L}\\p{N}\\n]|${TAILS})*$` +
    `|(?:${VALUE}(?:off|false)|${KEY}${GAP}off)${NOT_A_FACT}` +
    `|(?:${VALUE}(?:none|no|never)|${NONE}|only speak when (?:asked|spoken to))(?: ${TAILS})*${REMARK})`,
  'imu',
)
export const viewsOffByBrief = (...texts: readonly string[]): boolean => texts.some(text => OFF_BY_BRIEF.test(text))

const END = '(?: (?:please|now|today|here|ok|okay|thanks|thank you|for now|from now on|(?:in|during|for|on) (?:this|the|the rest of (?:this|the)) (?:meeting|call)|any ?more|at all|with us|unless we ask|unless asked))*$'
const VIEWS = '(?:views?|opinions?|thoughts?|comments?|ideas?|suggestions?|input|two cents|remarks?)'
const CHIME = '(?:chime|jump|butt|cut|weigh|step) in'
const SPEAK = `(?:speak(?: up)?|talk|answer|reply|respond|say (?:something|anything)|${CHIME}|interrupt(?: us)?|comment|contribute|volunteer(?: anything)?|(?:give|share|offer)(?: us)? (?:your |any )?${VIEWS}|raise your hand)`
// "No", "just", "well" and "you can" stay where they are part of the request: "no more opinions", "just answer when asked", "we'll ask you".
const POLITE = new RegExp(
  '^(?:(?:please|ok|okay|hey|no(?! (?:more|unsolicited|unasked|views|opinions|suggestions|interruptions)\\b)|alright|right|well(?! ask\\b)|so|and|but|now|sorry|thanks|thank you|can you|could you|would you|will you|' +
    `just(?! ${SPEAK})|lets|from now on|for now|you should|you can(?= only\\b)|(?:id|wed|i would|we would) like you to|(?:we|i) (?:need|want) you to) )*`,
)
const ASKED =
  '(?:(?:you are|youre|you get|being) )?(?:asked|called(?: on| upon)?|spoken to|addressed|needed|invited)' +
  '|(?:we|i|you|someone|somebody|anyone|anybody|people|one of us) (?:asks?|calls?(?: on)?|needs?|wants?|speaks? to|talks? to|address(?:es)?|says?)'
const ASKS = `(?:${ASKED})(?: (?:for )?(?:you|your ${VIEWS}|your name|it|them))?(?: (?:to|directly|by name|a question|something|for it|first))*`
const OFF = new RegExp(
  '^(?:' +
    [
      `(?:only|just) ${SPEAK} (?:when|if|once|after) ${ASKS}`, `${SPEAK} only (?:when|if|once|after) ${ASKS}`,
      `(?:dont|do not) ${SPEAK} (?:unless|until|till) ${ASKS}`, `(?:(?:stay|keep|be|remain) (?:quiet|silent)|stop (?:talking|speaking)) (?:unless|until|till) ${ASKS}`,
      `keep (?:your|any|all your) ${VIEWS} to yourself`, 'no (?:(?:more |unsolicited |unasked )(?:suggestions|views|opinions|interruptions)|(?:views|opinions|interruptions))',
      `(?:stop|quit) (?:sharing|giving|offering|volunteering|with)(?: us)? (?:your |any |any more |the )?(?:unsolicited )?${VIEWS}`, `(?:dont|do not) (?:share|give|offer|volunteer)(?: us)? (?:your |any |any more |more )?(?:unsolicited )?${VIEWS}`,
      '(?:stop|quit) (?:raising|putting up) your hand', '(?:dont|do not) (?:raise your hand|put your hand up)(?: again)?', `(?:dont|do not) (?:interrupt|${CHIME}|volunteer)(?: us| me)?(?: again)?`,
      'stop (?:chiming|jumping|butting|cutting|weighing|stepping) in', 'stop (?:speaking up|interrupting(?: us| me)?|commenting|volunteering)',
      `(?:well|we will) ask (?:you )?(?:for (?:your )?${VIEWS} )?(?:when|if) we (?:need|want) (?:you|it|them|one|your ${VIEWS})`,
    ].join('|') +
    ')' + END,
)
// Allowing them is a word that lasts: "you can ...", or "... whenever you like". "Share your thoughts" asks for one, now, and
// "can you speak up?" for a louder voice: neither undoes "only speak when we ask".
const OFFER = `(?:(?:share|give|offer)(?: us)? your ${VIEWS}|speak up|${CHIME}|raise your hand|contribute)`
const HAVING = '(?:when|if|whenever) you (?:have|see|think of|want to say) (?:something|anything|one|any)(?: to (?:say|add|share))?'
const WHENEVER = `(?:any ?time|whenever you (?:like|want)|${HAVING})`
const ON = new RegExp(
  `^(?:(?:you (?:can|may)|feel free to|its (?:ok|okay|fine) to) (?:${OFFER}|(?:share|give|offer) (?:views|opinions))(?: (?:again|too|as well|${WHENEVER}))*|${OFFER}(?: again)? ${WHENEVER}|(?:share|offer) your (?:views|opinions) again)${END}`,
)
const LASTS = new RegExp(` ${WHENEVER}`)
// "You can share your view", to its raised hand, is "go ahead".
const NOW = new RegExp(`^(?:you (?:can|may)|feel free to|its (?:ok|okay|fine) to) (?:(?:share|give|offer)(?: us)? your ${VIEWS}|speak(?: up)?|share|${CHIME})${END}`)
// The request, and then a "sorry" to the assistant: said to whoever interrupted it.
const CUT_IN = `(?:\\binterrupt(?:ing)?|\\binterruptions|\\b${CHIME}|\\b(?:chiming|jumping|butting|cutting|weighing|stepping) in)`
const DEFENDS = new RegExp(`${CUT_IN}(?: us| me)?(?: (?:im|so|very))* sorry$`)
const CUTS_IN = new RegExp(CUT_IN)
const HEAR = new RegExp(`^(?:(?:whats|what is|what are|(?:lets )?(?:hear|have)|give us|tell us|share|we(?:d| would) (?:like|love) to hear|id (?:like|love) to hear) your (?:view|opinion|thought|take|point|idea|suggestion|comment)s?|what do you think|what are you thinking|what (?:did|do) you want to say|whats on your mind|what is on your mind)(?: (?:then|about (?:this|that|it)|on (?:this|that|it)))?${END}`)
// What may stand beside the request, in a sentence of its own: "Alex, stop. Only speak when asked."
const BESIDE = /^(?:(?:please|thanks|thank you|ok|okay|no|hey|sorry|not (?:now|yet)|never ?mind|shut up|(?:put|take) your hand down|lower your hand|stop(?: it| that| talking| there)?|enough|thats enough|be quiet|quiet|shh+|hush)(?: |$))*$/

// Said over a view, these ask something of the assistant, but no question: it is to stop.
const STOPS =
  /(?:^| )(?:(?:can|could|would|will) you (?:please |just )?(?:stop(?: it| that| there| talking| speaking| interrupting(?: us| me)?)?|be quiet)|let [\p{L}\p{N}]+ (?:finish|speak|talk)(?: (?:her|his|their|my|our|the|that|this) \p{L}+)?)(?: (?:please|now|first|for now))*$/u

export interface ViewWords {
  /** "Alex, only speak when we ask" ('off') or "Alex, you can speak up again" ('on'), said to it by name. Else null. */
  request(line: string): 'off' | 'on' | null
  /** "What's your view, Alex?": an invitation, when its hand is up for a view. */
  invites(line: string): boolean
  /** "Alex, can you stop?", "Alex, let Priya finish": no question about what it was saying. */
  stops(line: string): boolean
}

/** The rules for these names. Pure, as makeJokesRequest is. */
export function makeViewWords(agent: AgentName): ViewWords {
  const names = new Set([agent.name, ...agent.variants].map(fold))
  const wordsOf = (line: string) => [...fold(line).replace(/['’]/g, '').matchAll(/[\p{L}\p{N}]+/gu)].map(m => m[0])
  const said = (line: string) => (line.length > 200 ? null : saidToIt(names, line, '', words => words.replace(POLITE, '').trimEnd()))
  const isOff = (line: string): boolean => {
    const words = said(line)
    if (!words || !OFF.test(words)) return false
    const last = names.has(wordsOf(line).at(-1)!)
    // "No suggestions, Alex?" asks for some, and "No opinions, Alex." has none to give.
    if (words.startsWith('no ') && (line.includes('?') || (last && !/^no (?:more|unsolicited|unasked) /.test(words)))) return false
    // "Please stop interrupting Alex" is said to someone else.
    return !(last && /\binterrupt(?:ing)?$/.test(words) && !/interrupt(?:ing)?\s*[^\p{L}\p{N}\s]+\s*[\p{L}\p{N}'’]+\W*$/iu.test(line))
  }
  /** The same in a sentence of its own, beside "stop" or "thanks". */
  const partIsOff = (line: string): boolean => {
    // "Only speak when we ask, okay?" is no question.
    const asked = line.replace(/[\s,]+(?:ok(?:ay)?|all ?right|please|thanks)\s*\?\s*$/i, '')
    if (line.length > 200 || asked.includes('?')) return false
    const parts = asked.split(/[.,;:!?…–—]+|\s-+\s/)
    const rest = parts.filter(part => !BESIDE.test(wordsOf(part).filter(word => !names.has(word)).join(' ')))
    const named = parts.findIndex(part => wordsOf(part).some(word => names.has(word)))
    if (named < 0 || rest.length !== 1) return false
    // The name stays on the side it was said on.
    const at = parts.indexOf(rest[0])
    return isOff(named === at ? rest[0] : named < at ? `${agent.name}, ${rest[0]}` : `${rest[0]}, ${agent.name}`)
  }
  /** "Please don't interrupt. Sorry, Alex." is said to whoever interrupted it. */
  const toSomeoneElse = (line: string): boolean => {
    const words = wordsOf(line)
    const at = words.findIndex(word => names.has(word))
    if (at === words.length - 1 && DEFENDS.test(words.slice(0, at).join(' '))) return true
    const sentences = line.split(/[.!?…]+/).map(wordsOf)
    const named = sentences.findIndex(sentence => sentence.some(word => names.has(word)))
    const then = (sentences[named] ?? []).map(word => (names.has(word) ? '@' : word)).join(' ')
    return CUTS_IN.test(sentences.slice(0, Math.max(0, named)).flat().join(' ')) && /^(?:(?:(?:im|so|very) )*sorry @|@ (?:(?:im|so|very) )*sorry|(?:thanks|thank you) @$)/.test(then)
  }
  /** "Alex? No more suggestions." calls it first: no question. */
  const called = (line: string): string => {
    const at = line.indexOf('?')
    const words = wordsOf(line.slice(0, Math.max(0, at)))
    const rest = line.slice(at + 1)
    return words.some(word => names.has(word)) && words.every(word => names.has(word) || /^(?:hey|ok|okay|sorry)$/.test(word)) && wordsOf(rest).length ? `${line.slice(0, at)},${rest}` : line
  }
  // "Can you share your views again?" asks to hear them once more, unless it is for "whenever you have something".
  const allows = (line: string) => ON.test(said(line) ?? '') && (!/\b(?:can|could|would|will) you\b/i.test(line) || LASTS.test(wordsOf(line).join(' ')))
  return {
    request: raw => {
      const line = called(raw)
      return (isOff(line) || partIsOff(line)) && !toSomeoneElse(line) ? 'off' : allows(line) ? 'on' : null
    },
    invites: line => [HEAR, NOW].some(rule => rule.test(said(line) ?? '')),
    stops: line => STOPS.test(wordsOf(line).filter((word, i, words) => i < words.length - 1 || !names.has(word)).join(' ')),
  }
}
const RULES = makeViewWords(identity)
export const viewsRequest = RULES.request
export const invitesView = RULES.invites
export const asksToStop = RULES.stops
