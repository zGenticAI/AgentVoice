// The words that go with a view the assistant offers unasked (SHARE_VIEWS; when it does is src/pipeline/listen.ts): asking it
// for none ("Alex, only speak when we ask"), allowing them again, and asking to hear the one its hand is up for ("What's
// your view, Alex?"). In English only. Closed lists, as in mode.ts: a line they don't know is read as ever.
import { type AgentName, fold, identity } from '../identity.ts'
import { saidToIt } from './humour.ts'

const [KEY, OFF_VALUE] = ['(?:shar(?:e|ing)[ _]|unasked )?(?:views?|opinions?)(?: (?:and|or) (?:views?|opinions?))?', '(?:off|no|none|never|0|false)']
const [MARK, GAP] = ['(?:[^\\p{L}\\p{N}\\n]|\\d+[.)])*', '[^\\p{L}\\p{N}\\n:=]*']
/**
 * Whether what the owner wrote for the meeting turns its views off: a line of its own such as "Views: off", "Opinions: none" or
 * "Give no opinions in this meeting". Nothing may follow on it: "Views: 0 this week" and "No opinions on the vendor yet" are facts.
 */
const OFF_BY_BRIEF = new RegExp(
  `^${MARK}(?:${KEY}${GAP}(?:(?:[:=]|(?:is|are)\\b)${GAP}${OFF_VALUE}|off)` +
    '|(?:(?:give|share|offer|volunteer) )?no (?:unasked )?(?:views|opinions)|(?:do not|don[\'’]?t|never) (?:give|share|offer|volunteer)(?: any)?(?: unasked)? (?:views|opinions)' +
    '|only speak when (?:asked|spoken to))' +
    '(?:[^\\p{L}\\p{N}\\n]|(?:please|by default|unasked|(?:in|for|during) (?:this|the) (?:meeting|call|one)|(?:in|for) this)(?![\\p{L}\\p{N}]))*$',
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
const WHENEVER = '(?:any ?time|whenever you (?:like|want|have (?:something|one|any)|see (?:something|one)|think of (?:something|one)|want to say something))'
const ON = new RegExp(
  `^(?:(?:you (?:can|may)|feel free to|its (?:ok|okay|fine) to) ${OFFER}(?: (?:again|too|as well|${WHENEVER}|(?:when|if) you (?:have|see|think of|want to say) (?:something|anything|one)))*|${OFFER}(?: again)? ${WHENEVER})${END}`,
)
const HEAR = new RegExp(`^(?:(?:whats|what is|what are|(?:lets )?(?:hear|have)|give us|tell us|share|we(?:d| would) (?:like|love) to hear|id (?:like|love) to hear) your (?:view|opinion|thought|take|point|idea|suggestion|comment)s?|what do you think|what are you thinking|what (?:did|do) you want to say|whats on your mind|what is on your mind)(?: (?:then|about (?:this|that|it)|on (?:this|that|it)))?${END}`)
// What may stand beside the request, in a sentence of its own: "Alex, stop. Only speak when asked."
const BESIDE = /^(?:(?:please|thanks|thank you|ok|okay|no|hey|sorry|stop(?: it| that| talking| there)?|enough|thats enough|be quiet|quiet|shh+|hush)(?: |$))*$/

export interface ViewWords {
  /** "Alex, only speak when we ask" ('off') or "Alex, you can speak up again" ('on'), said to it by name. Else null. */
  request(line: string): 'off' | 'on' | null
  /** "What's your view, Alex?": an invitation, when its hand is up for a view. */
  invites(line: string): boolean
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
    if (words.startsWith('no ') && (/\?\s*$/.test(line) || (last && !/^no (?:more|unsolicited|unasked) /.test(words)))) return false
    // "Please stop interrupting Alex" is said to someone else.
    return !(last && /\binterrupt(?:ing)?$/.test(words) && !/interrupt(?:ing)?\s*[^\p{L}\p{N}\s]+\s*[\p{L}\p{N}'’]+\W*$/iu.test(line))
  }
  /** The same in a sentence of its own, beside "stop" or "thanks". */
  const partIsOff = (line: string): boolean => {
    if (line.length > 200 || /\?\s*$/.test(line)) return false
    const parts = line.split(/[.,;:!?…–—]+|\s-+\s/)
    const rest = parts.filter(part => !BESIDE.test(wordsOf(part).filter(word => !names.has(word)).join(' ')))
    const named = parts.findIndex(part => wordsOf(part).some(word => names.has(word)))
    if (named < 0 || rest.length !== 1) return false
    // The name stays on the side it was said on.
    const at = parts.indexOf(rest[0])
    return isOff(named === at ? rest[0] : named < at ? `${agent.name}, ${rest[0]}` : `${rest[0]}, ${agent.name}`)
  }
  return {
    request: line => (isOff(line) || partIsOff(line) ? 'off' : ON.test(said(line) ?? '') ? 'on' : null),
    invites: line => HEAR.test(said(line) ?? ''),
  }
}
const RULES = makeViewWords(identity)
export const viewsRequest = RULES.request
export const invitesView = RULES.invites
